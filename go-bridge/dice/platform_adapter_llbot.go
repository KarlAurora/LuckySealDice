package dice

import (
	"errors"
	"strings"
	"sync"
	"sync/atomic"

	"sealdice-core/message"
)

const (
	llbotProtocolType = "llbot"

	targetTypeGroup        = "group"
	targetTypePrivate      = "private"
	privateGroupIDPrefix   = "PG-"
	privateChannelIDPrefix = "private:"

	rpcActionSendMessage  = "action.sendMessage"
	rpcActionSendForward  = "action.sendForward"
	rpcActionSendFile     = "action.sendFile"
	rpcActionSetGroupCard = "action.setGroupCard"
	rpcActionQuitGroup    = "action.quitGroup"
	rpcActionMemberBan    = "action.memberBan"
	rpcActionMemberKick   = "action.memberKick"
	rpcActionGetGroupInfo = "action.getGroupInfo"
	rpcActionEditMessage  = "action.editMessage"
	rpcActionRecallMsg    = "action.recallMessage"

	// Bound referrer cache size per adapter to prevent unbounded memory growth across long runs.
	maxReferrersPerAdapter = 2048
)

var errIPCClientUnbound = errors.New("LLBot IPC client is not bound")

type llbotExecScope struct {
	referrerKey string
	replyCount  atomic.Int64
}

// PlatformAdapterLLBot bridges SealDice's PlatformAdapter & forwardMsgSender interfaces
// directly to LuckyLilliaBot's neutral Bot layer over loopback JSON-RPC 2.0.
type PlatformAdapterLLBot struct {
	EndPoint *EndPointInfo `json:"-" yaml:"-"`
	BotSid   string        `json:"botSid" yaml:"botSid"`
	Platform string        `json:"platform" yaml:"platform"`
	SelfID   string        `json:"selfId" yaml:"selfId"`

	client *LLBotIPCClient `json:"-" yaml:"-"`

	// execMu serializes Execute() calls per bot adapter so activeScope and CmdExecutedNum
	// never cross-talk when concurrent inbound RPC frames arrive on the same bot.
	execMu      sync.Mutex
	scopeMu     sync.RWMutex
	activeScope *llbotExecScope
	refByTarget map[string]string
	refOrder    []string
}

var (
	_ PlatformAdapter  = (*PlatformAdapterLLBot)(nil)
	_ forwardMsgSender = (*PlatformAdapterLLBot)(nil)
)

func llbotFormatTargetKey(targetType, rawTarget string) string {
	return targetType + ":" + rawTarget
}

func (pa *PlatformAdapterLLBot) storeReferrerLocked(targetKey, referrerKey string) {
	if pa.refByTarget == nil {
		pa.refByTarget = make(map[string]string)
	}
	if _, exists := pa.refByTarget[targetKey]; !exists {
		pa.refOrder = append(pa.refOrder, targetKey)
	}
	pa.refByTarget[targetKey] = referrerKey

	for len(pa.refByTarget) > maxReferrersPerAdapter && len(pa.refOrder) > 0 {
		evictedKey := pa.refOrder[0]
		pa.refOrder = pa.refOrder[1:]
		delete(pa.refByTarget, evictedKey)
	}
}

func (pa *PlatformAdapterLLBot) beginExec(targetKey, referrerKey string) *llbotExecScope {
	scope := &llbotExecScope{referrerKey: referrerKey}
	pa.scopeMu.Lock()
	pa.activeScope = scope
	if referrerKey != "" && targetKey != "" {
		pa.storeReferrerLocked(targetKey, referrerKey)
	}
	pa.scopeMu.Unlock()
	return scope
}

func (pa *PlatformAdapterLLBot) endExec(scope *llbotExecScope) int64 {
	pa.scopeMu.Lock()
	if pa.activeScope == scope {
		pa.activeScope = nil
	}
	pa.scopeMu.Unlock()
	return scope.replyCount.Load()
}

func (pa *PlatformAdapterLLBot) recordReplyAndReferrer(targetKey string) string {
	pa.scopeMu.RLock()
	scope := pa.activeScope
	referrerKey := ""
	if scope != nil {
		scope.replyCount.Add(1)
		referrerKey = scope.referrerKey
	}
	if referrerKey == "" && targetKey != "" && pa.refByTarget != nil {
		referrerKey = pa.refByTarget[targetKey]
	}
	pa.scopeMu.RUnlock()
	return referrerKey
}

func (pa *PlatformAdapterLLBot) newTargetActionParams(targetType, targetID string) map[string]any {
	rawTarget := llbotExtractRawID(targetID)
	referrerKey := pa.recordReplyAndReferrer(llbotFormatTargetKey(targetType, rawTarget))
	params := map[string]any{
		"botSid":     pa.BotSid,
		"targetType": targetType,
		"targetId":   rawTarget,
	}
	if referrerKey != "" {
		params["referrerKey"] = referrerKey
	}
	return params
}

func (pa *PlatformAdapterLLBot) withEndpointStateLock(fn func()) {
	if pa.client != nil {
		pa.client.withEndpointLock(fn)
		return
	}
	fn()
}

func (pa *PlatformAdapterLLBot) logWarnf(format string, args ...any) {
	if pa.EndPoint != nil && pa.EndPoint.Session != nil && pa.EndPoint.Session.Parent != nil && pa.EndPoint.Session.Parent.Logger != nil {
		pa.EndPoint.Session.Parent.Logger.Warnf(format, args...)
	}
}

func (pa *PlatformAdapterLLBot) callAction(method string, params map[string]any, result any) error {
	if pa.client == nil {
		return errIPCClientUnbound
	}
	return pa.client.Call(method, params, result)
}

func extractLLBotChannelID(ctx *MsgContext) string {
	if ctx == nil {
		return ""
	}
	isPrivateContext := ctx.IsPrivate || (ctx.Group != nil && strings.HasPrefix(ctx.Group.GroupID, privateGroupIDPrefix))
	if isPrivateContext {
		if ctx.Player != nil && ctx.Player.UserID != "" {
			return privateChannelIDPrefix + llbotExtractRawID(ctx.Player.UserID)
		}
		return ""
	}
	if ctx.Group != nil && ctx.Group.GroupID != "" {
		return llbotExtractRawID(ctx.Group.GroupID)
	}
	return ""
}

// Serve satisfies PlatformAdapter; lifecycle is driven by LLBotIPCClient instead of a per-adapter loop.
func (pa *PlatformAdapterLLBot) Serve() int {
	pa.withEndpointStateLock(func() {
		if pa.EndPoint != nil && pa.client != nil && pa.client.IsConnected() {
			pa.EndPoint.State = StateConnected
		}
	})
	return 0
}

// DoRelogin reports whether the backing IPC connection to LuckyLilliaBot is active.
func (pa *PlatformAdapterLLBot) DoRelogin() bool {
	return pa.client != nil && pa.client.IsConnected()
}

// SetEnable updates the endpoint's enabled flag and connection state safely under the endpoint lock.
func (pa *PlatformAdapterLLBot) SetEnable(isEnabled bool) {
	pa.withEndpointStateLock(func() {
		if pa.EndPoint == nil {
			return
		}
		pa.EndPoint.Enable = isEnabled
		if isEnabled && pa.client != nil && pa.client.IsConnected() {
			pa.EndPoint.State = StateConnected
		} else {
			pa.EndPoint.State = StateDisconnected
		}
	})
}

func (pa *PlatformAdapterLLBot) notifyMessageSent(ctx *MsgContext, msgType, targetID, text, messageID, flag string) {
	if pa.EndPoint == nil || pa.EndPoint.Session == nil || ctx == nil {
		return
	}
	msg := &Message{
		MessageType: msgType,
		Platform:    pa.EndPoint.Platform,
		RawID:       messageID,
		Message:     text,
		Sender: SenderBase{
			UserID:   pa.EndPoint.UserID,
			Nickname: pa.EndPoint.Nickname,
			IsRobot:  true,
		},
	}
	if msgType == targetTypeGroup {
		msg.GroupID = targetID
	}
	pa.EndPoint.Session.OnMessageSend(ctx, msg, flag)
}

func normalizeCommandInfoForWire(commandInfo any, shouldStripHiddenItems bool) any {
	infoMap, ok := commandInfo.(map[string]any)
	if !ok {
		return commandInfo
	}
	normalized := make(map[string]any, len(infoMap))
	for key, value := range infoMap {
		if shouldStripHiddenItems && key == "items" {
			continue
		}
		if key == "hide" {
			normalized["isHidden"] = value
			continue
		}
		normalized[key] = value
	}
	if shouldStripHiddenItems {
		normalized["isHidden"] = true
	}
	return normalized
}

func buildLLBotActionMeta(ctx *MsgContext, targetType string) map[string]any {
	if ctx == nil {
		return nil
	}
	meta := make(map[string]any, 5)
	if ctx.CommandHideFlag != "" {
		meta["commandHideFlag"] = ctx.CommandHideFlag
	}
	if ctx.Player != nil && ctx.Player.Name != "" {
		meta["playerName"] = ctx.Player.Name
	}
	if ctx.Group != nil {
		if ctx.Group.GroupName != "" {
			meta["groupName"] = ctx.Group.GroupName
		}
		if ctx.Group.System != "" {
			meta["ruleSystem"] = ctx.Group.System
		}
	}
	if ctx.CommandInfo != nil {
		// Never leak hidden roll item values alongside the public group notice.
		isHiddenGroupNotice := targetType == targetTypeGroup && ctx.CommandHideFlag != ""
		meta["commandInfo"] = normalizeCommandInfoForWire(ctx.CommandInfo, isHiddenGroupNotice)
	}
	if len(meta) == 0 {
		return nil
	}
	return meta
}

func (pa *PlatformAdapterLLBot) sendAction(
	ctx *MsgContext,
	targetType string,
	targetID string,
	text string,
	elements []LLBotWireElement,
	flag string,
) {
	if pa.client == nil {
		return
	}
	params := pa.newTargetActionParams(targetType, targetID)
	if text != "" {
		params["text"] = text
	}
	if len(elements) > 0 {
		params["elements"] = elements
	}
	if meta := buildLLBotActionMeta(ctx, targetType); meta != nil {
		params["meta"] = meta
	}

	var sendResult struct {
		MessageIDs []string `json:"messageIds"`
		FinalText  string   `json:"finalText"`
	}
	if err := pa.callAction(rpcActionSendMessage, params, &sendResult); err != nil {
		pa.logWarnf("[LLBot] %s failed: %v", rpcActionSendMessage, err)
		return
	}
	loggedText := text
	if sendResult.FinalText != "" {
		loggedText = sendResult.FinalText
	}
	sentMessageID := ""
	if len(sendResult.MessageIDs) > 0 {
		sentMessageID = sendResult.MessageIDs[0]
	}
	pa.notifyMessageSent(ctx, targetType, targetID, loggedText, sentMessageID, flag)
}

// SendToPerson sends a plain text message to a private user via LLBot.
func (pa *PlatformAdapterLLBot) SendToPerson(ctx *MsgContext, userID string, text string, flag string) {
	pa.sendAction(ctx, targetTypePrivate, userID, text, nil, flag)
}

// SendToGroup sends a plain text message to a group via LLBot.
func (pa *PlatformAdapterLLBot) SendToGroup(ctx *MsgContext, groupID string, text string, flag string) {
	pa.sendAction(ctx, targetTypeGroup, groupID, text, nil, flag)
}

// SendSegmentToGroup sends rich message segments to a group via LLBot.
func (pa *PlatformAdapterLLBot) SendSegmentToGroup(ctx *MsgContext, groupID string, msg []message.IMessageElement, flag string) {
	pa.sendAction(ctx, targetTypeGroup, groupID, "", sealElementsToLLBotWire(msg), flag)
}

// SendSegmentToPerson sends rich message segments to a private user via LLBot.
func (pa *PlatformAdapterLLBot) SendSegmentToPerson(ctx *MsgContext, userID string, msg []message.IMessageElement, flag string) {
	pa.sendAction(ctx, targetTypePrivate, userID, "", sealElementsToLLBotWire(msg), flag)
}

func (pa *PlatformAdapterLLBot) sendForward(targetType, targetID string, nodes []forwardNode) bool {
	if pa.client == nil || len(nodes) == 0 {
		return false
	}
	wireNodes := make([]map[string]string, 0, len(nodes))
	for _, node := range nodes {
		wireNodes = append(wireNodes, map[string]string{
			"name":    node.Data.Name,
			"uin":     node.Data.Uin,
			"content": node.Data.Content,
		})
	}
	params := pa.newTargetActionParams(targetType, targetID)
	params["nodes"] = wireNodes

	var forwardResult struct {
		IsOk bool `json:"isOk"`
	}
	if err := pa.callAction(rpcActionSendForward, params, &forwardResult); err != nil {
		return false
	}
	return forwardResult.IsOk
}

// SendGroupForwardMsg sends a merged forward message to a group.
func (pa *PlatformAdapterLLBot) SendGroupForwardMsg(_ *MsgContext, groupID string, nodes []forwardNode) bool {
	return pa.sendForward(targetTypeGroup, groupID, nodes)
}

// SendPrivateForwardMsg sends a merged forward message to a private user.
func (pa *PlatformAdapterLLBot) SendPrivateForwardMsg(_ *MsgContext, userID string, nodes []forwardNode) bool {
	return pa.sendForward(targetTypePrivate, userID, nodes)
}

func (pa *PlatformAdapterLLBot) sendFile(targetType, targetID, filePath string) {
	if pa.client == nil {
		return
	}
	params := pa.newTargetActionParams(targetType, targetID)
	params["path"] = filePath
	_ = pa.callAction(rpcActionSendFile, params, nil)
}

// SendFileToPerson uploads a local or remote file to a private user.
func (pa *PlatformAdapterLLBot) SendFileToPerson(_ *MsgContext, userID string, filePath string, _ string) {
	pa.sendFile(targetTypePrivate, userID, filePath)
}

// SendFileToGroup uploads a local or remote file to a group.
func (pa *PlatformAdapterLLBot) SendFileToGroup(_ *MsgContext, groupID string, filePath string, _ string) {
	pa.sendFile(targetTypeGroup, groupID, filePath)
}

// SetGroupCardName updates the sender's group nickname card via LLBot.
func (pa *PlatformAdapterLLBot) SetGroupCardName(ctx *MsgContext, name string) {
	if ctx == nil || ctx.Group == nil || ctx.Player == nil {
		return
	}
	_ = pa.callAction(rpcActionSetGroupCard, map[string]any{
		"botSid":   pa.BotSid,
		"groupId":  llbotExtractRawID(ctx.Group.GroupID),
		"userId":   llbotExtractRawID(ctx.Player.UserID),
		"cardName": name,
	}, nil)
}

// QuitGroup leaves the specified group via LLBot.
func (pa *PlatformAdapterLLBot) QuitGroup(_ *MsgContext, groupID string) {
	_ = pa.callAction(rpcActionQuitGroup, map[string]any{
		"botSid":  pa.BotSid,
		"groupId": llbotExtractRawID(groupID),
	}, nil)
}

// MemberBan mutes a group member for the specified duration in seconds.
func (pa *PlatformAdapterLLBot) MemberBan(groupID string, userID string, durationSec int64) {
	_ = pa.callAction(rpcActionMemberBan, map[string]any{
		"botSid":      pa.BotSid,
		"groupId":     llbotExtractRawID(groupID),
		"userId":      llbotExtractRawID(userID),
		"durationSec": durationSec,
	}, nil)
}

// MemberKick removes a member from the specified group.
func (pa *PlatformAdapterLLBot) MemberKick(groupID string, userID string) {
	_ = pa.callAction(rpcActionMemberKick, map[string]any{
		"botSid":  pa.BotSid,
		"groupId": llbotExtractRawID(groupID),
		"userId":  llbotExtractRawID(userID),
	}, nil)
}

// GetGroupInfoAsync fetches and caches the group's display name asynchronously.
func (pa *PlatformAdapterLLBot) GetGroupInfoAsync(groupID string) {
	if pa.client == nil || pa.EndPoint == nil || pa.EndPoint.Session == nil || pa.EndPoint.Session.Parent == nil {
		return
	}
	diceInstance := pa.EndPoint.Session.Parent
	rawGroupID := llbotExtractRawID(groupID)
	go func() {
		var groupResult struct {
			GroupName string `json:"groupName"`
		}
		if err := pa.callAction(rpcActionGetGroupInfo, map[string]any{
			"botSid":  pa.BotSid,
			"groupId": rawGroupID,
		}, &groupResult); err != nil {
			return
		}
		if groupResult.GroupName == "" || diceInstance.Parent == nil {
			return
		}
		diceInstance.Parent.GroupNameCache.Store(groupID, &GroupNameCacheItem{Name: groupResult.GroupName})
		if groupInfo, ok := pa.EndPoint.Session.ServiceAtNew.Load(groupID); ok && groupInfo != nil {
			groupInfo.GroupName = groupResult.GroupName
			groupInfo.MarkDirty(diceInstance)
		}
	}()
}

// EditMessage edits an already-sent message when supported by the underlying LLBot platform.
func (pa *PlatformAdapterLLBot) EditMessage(ctx *MsgContext, msgID, text string) {
	_ = pa.callAction(rpcActionEditMessage, map[string]any{
		"botSid":    pa.BotSid,
		"channelId": extractLLBotChannelID(ctx),
		"messageId": msgID,
		"text":      text,
	}, nil)
}

// RecallMessage recalls an already-sent message via LLBot.
func (pa *PlatformAdapterLLBot) RecallMessage(ctx *MsgContext, msgID string) {
	_ = pa.callAction(rpcActionRecallMsg, map[string]any{
		"botSid":    pa.BotSid,
		"channelId": extractLLBotChannelID(ctx),
		"messageId": msgID,
	}, nil)
}
