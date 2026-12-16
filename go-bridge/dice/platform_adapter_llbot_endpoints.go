package dice

import (
	"runtime"
	"time"

	"github.com/google/uuid"
)

func bindLLBotAdapter(
	adapter *PlatformAdapterLLBot,
	endpoint *EndPointInfo,
	client *LLBotIPCClient,
	session *IMSession,
	bot *LLBotBotSnapshot,
) {
	if bot != nil {
		adapter.BotSid = bot.Sid
		adapter.Platform = bot.Platform
		adapter.SelfID = bot.SelfID
	}
	adapter.EndPoint = endpoint
	adapter.client = client
	endpoint.Session = session
}

func saveDiceIfPruned(diceInstance *Dice, hasPruned bool) {
	if hasPruned && diceInstance.IsAlreadyLoadConfig {
		diceInstance.Save(false)
	}
}

func (c *LLBotIPCClient) reclaimPersistedEndpointsLocked(diceInstance *Dice) bool {
	seenKey := make(map[string]struct{}, len(c.endpoints))
	for sid := range c.endpoints {
		seenKey[sid] = struct{}{}
	}

	filtered := make([]*EndPointInfo, 0, len(diceInstance.ImSession.EndPoints))
	hasPruned := false

	for _, endpoint := range diceInstance.ImSession.EndPoints {
		if endpoint == nil || endpoint.ProtocolType != llbotProtocolType {
			filtered = append(filtered, endpoint)
			continue
		}

		adapter, ok := endpoint.Adapter.(*PlatformAdapterLLBot)
		if !ok || adapter == nil {
			hasPruned = true
			continue
		}

		if existing, isTracked := c.endpoints[adapter.BotSid]; isTracked && adapter.BotSid != "" {
			if existing == endpoint {
				filtered = append(filtered, endpoint)
			} else {
				hasPruned = true
			}
			continue
		}

		dedupeKey := adapter.BotSid
		if dedupeKey == "" {
			dedupeKey = endpoint.Platform + ":" + endpoint.UserID
		}
		if _, isDuplicate := seenKey[dedupeKey]; isDuplicate {
			hasPruned = true
			continue
		}

		seenKey[dedupeKey] = struct{}{}
		bindLLBotAdapter(adapter, endpoint, c, diceInstance.ImSession, nil)
		if adapter.BotSid != "" {
			c.endpoints[adapter.BotSid] = endpoint
		}
		filtered = append(filtered, endpoint)
	}

	if hasPruned {
		diceInstance.ImSession.EndPoints = filtered
		diceInstance.ImSession.RefreshEndPointsSnapshot()
	}
	return hasPruned
}

func (c *LLBotIPCClient) findLegacyPersistedEndpointLocked(
	diceInstance *Dice,
	sealPlatform string,
	userID string,
) *EndPointInfo {
	for _, candidate := range diceInstance.ImSession.EndPoints {
		if candidate == nil || candidate.ProtocolType != llbotProtocolType {
			continue
		}
		adapter, ok := candidate.Adapter.(*PlatformAdapterLLBot)
		if !ok || adapter == nil {
			continue
		}
		if adapter.BotSid == "" && candidate.Platform == sealPlatform && candidate.UserID == userID {
			return candidate
		}
	}
	return nil
}

func (c *LLBotIPCClient) createEndpointLocked(
	diceInstance *Dice,
	bot LLBotBotSnapshot,
	sealPlatform string,
	userID string,
) *EndPointInfo {
	nickname := bot.Nickname
	if nickname == "" {
		nickname = bot.SelfID
	}
	adapter := &PlatformAdapterLLBot{
		BotSid:   bot.Sid,
		Platform: bot.Platform,
		SelfID:   bot.SelfID,
		client:   c,
	}
	endpoint := &EndPointInfo{
		EndPointInfoBase: EndPointInfoBase{
			ID:           uuid.NewString(),
			Nickname:     nickname,
			UserID:       userID,
			Platform:     sealPlatform,
			ProtocolType: llbotProtocolType,
			Enable:       true,
			Session:      diceInstance.ImSession,
		},
		Adapter: adapter,
	}
	adapter.EndPoint = endpoint
	c.endpoints[bot.Sid] = endpoint
	diceInstance.ImSession.EndPoints = append(diceInstance.ImSession.EndPoints, endpoint)
	diceInstance.ImSession.RefreshEndPointsSnapshot()
	return endpoint
}

func (c *LLBotIPCClient) ensureEndpointForDice(
	diceInstance *Dice,
	bot LLBotBotSnapshot,
	shouldReclaim bool,
) *EndPointInfo {
	sealPlatform := llbotPlatformToSeal(bot.Platform)
	userID := llbotFormatUserID(sealPlatform, bot.SelfID)

	c.epMu.Lock()
	hasPruned := false
	endpoint, exists := c.endpoints[bot.Sid]
	if !exists && shouldReclaim {
		hasPruned = c.reclaimPersistedEndpointsLocked(diceInstance)
		endpoint, exists = c.endpoints[bot.Sid]
	}
	if !exists {
		if legacy := c.findLegacyPersistedEndpointLocked(diceInstance, sealPlatform, userID); legacy != nil {
			c.endpoints[bot.Sid] = legacy
			endpoint = legacy
			exists = true
		}
	}

	if !exists {
		endpoint = c.createEndpointLocked(diceInstance, bot, sealPlatform, userID)
	} else if adapter, ok := endpoint.Adapter.(*PlatformAdapterLLBot); ok && adapter != nil {
		bindLLBotAdapter(adapter, endpoint, c, diceInstance.ImSession, &bot)
		endpoint.Enable = true
	}

	if bot.Nickname != "" {
		endpoint.Nickname = bot.Nickname
	}
	endpoint.UserID = userID
	endpoint.Platform = sealPlatform
	if bot.IsOnline {
		endpoint.State = StateConnected
	} else {
		endpoint.State = StateDisconnected
	}
	c.epMu.Unlock()

	saveDiceIfPruned(diceInstance, hasPruned)
	return endpoint
}

func (c *LLBotIPCClient) syncBots(bots []LLBotBotSnapshot) {
	// Serialize bot.sync snapshots so rapid online/offline transitions never interleave out of order.
	c.syncMu.Lock()
	defer c.syncMu.Unlock()

	diceInstance := c.dm.GetDice()
	if diceInstance == nil || diceInstance.ImSession == nil {
		return
	}

	c.epMu.Lock()
	hasPruned := c.reclaimPersistedEndpointsLocked(diceInstance)
	c.epMu.Unlock()

	seen := make(map[string]struct{}, len(bots))
	for _, bot := range bots {
		seen[bot.Sid] = struct{}{}
		c.ensureEndpointForDice(diceInstance, bot, false)
	}

	c.epMu.Lock()
	for sid, endpoint := range c.endpoints {
		if _, isPresent := seen[sid]; !isPresent {
			endpoint.State = StateDisconnected
		}
	}
	c.epMu.Unlock()

	saveDiceIfPruned(diceInstance, hasPruned)
}

func (c *LLBotIPCClient) buildStatus() map[string]any {
	var memStats runtime.MemStats
	runtime.ReadMemStats(&memStats)

	c.epMu.RLock()
	endpointStatuses := make([]map[string]any, 0, len(c.endpoints))
	for sid, endpoint := range c.endpoints {
		endpointStatuses = append(endpointStatuses, map[string]any{
			"id":             endpoint.ID,
			"botSid":         sid,
			"platform":       endpoint.Platform,
			"userId":         endpoint.UserID,
			"nickname":       endpoint.Nickname,
			"state":          int(endpoint.State),
			"isEnabled":      endpoint.Enable,
			"cmdExecutedNum": endpoint.CmdExecutedNum,
		})
	}
	c.epMu.RUnlock()

	return map[string]any{
		"isReady":     c.dm.IsReady,
		"coreVersion": VERSION.String(),
		"uptimeSec":   int64(time.Since(c.bootTime).Seconds()),
		"memoryAlloc": memStats.Alloc,
		"endpoints":   endpointStatuses,
	}
}
