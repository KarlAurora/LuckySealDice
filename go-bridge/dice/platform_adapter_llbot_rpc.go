package dice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"sealdice-core/dice/events"
	"sealdice-core/logger"
)

type llbotRPCFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *llbotRPCError  `json:"error,omitempty"`
}

type llbotRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type LLBotBotSnapshot struct {
	Sid      string   `json:"sid"`
	Platform string   `json:"platform"`
	SelfID   string   `json:"selfId"`
	Nickname string   `json:"nickname"`
	Online   bool     `json:"online"`
	Features []string `json:"features"`
}

type llbotInboundMessage struct {
	BotSid      string `json:"botSid"`
	Platform    string `json:"platform"`
	SelfID      string `json:"selfId"`
	MessageID   string `json:"messageId"`
	MessageType string `json:"messageType"`
	GroupID     string `json:"groupId"`
	GuildID     string `json:"guildId"`
	ChannelID   string `json:"channelId"`
	GroupName   string `json:"groupName"`
	Sender      struct {
		UserID    string `json:"userId"`
		Nickname  string `json:"nickname"`
		GroupRole string `json:"groupRole"`
		IsRobot   bool   `json:"isRobot"`
	} `json:"sender"`
	Timestamp    int64              `json:"timestamp"`
	RawText      string             `json:"rawText"`
	StrippedText string             `json:"strippedText"`
	AtSelf       bool               `json:"atSelf"`
	Elements     []LLBotWireElement `json:"elements"`
	ReferrerKey  string             `json:"referrerKey"`
}

type llbotInboundNotice struct {
	BotSid     string         `json:"botSid"`
	Type       string         `json:"type"`
	GroupID    string         `json:"groupId"`
	GuildID    string         `json:"guildId"`
	ChannelID  string         `json:"channelId"`
	UserID     string         `json:"userId"`
	OperatorID string         `json:"operatorId"`
	MessageID  string         `json:"messageId"`
	Timestamp  int64          `json:"timestamp"`
	Extra      map[string]any `json:"extra"`
}

// LLBotIPCClient manages the bidirectional JSON-RPC 2.0 WebSocket session with LuckyLilliaBot.
type LLBotIPCClient struct {
	dm         *DiceManager
	url        string
	token      string
	onShutdown func(reason string)

	connMu    sync.RWMutex
	conn      *websocket.Conn
	writeMu   sync.Mutex
	connected atomic.Bool

	pendingMu sync.Mutex
	pending   map[string]chan llbotRPCFrame
	nextID    atomic.Int64

	epMu      sync.RWMutex
	endpoints map[string]*EndPointInfo
	bootTime  time.Time
}

func NewLLBotIPCClient(dm *DiceManager, ipcURL, token string, onShutdown func(reason string)) *LLBotIPCClient {
	return &LLBotIPCClient{
		dm:         dm,
		url:        ipcURL,
		token:      token,
		onShutdown: onShutdown,
		pending:    make(map[string]chan llbotRPCFrame),
		endpoints:  make(map[string]*EndPointInfo),
		bootTime:   time.Now(),
	}
}

func (c *LLBotIPCClient) IsConnected() bool {
	return c.connected.Load()
}

func (c *LLBotIPCClient) Run(ctx context.Context) error {
	log := logger.M()
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := c.connectAndServe(ctx); err != nil && ctx.Err() == nil {
			log.Warnf("[LLBot] IPC session ended: %v, retrying in 2s", err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}

func (c *LLBotIPCClient) connectAndServe(ctx context.Context) error {
	headers := http.Header{}
	if c.token != "" {
		headers.Set("Authorization", "Bearer "+c.token)
	}

	dialer := websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
	}
	conn, _, err := dialer.DialContext(ctx, c.url, headers)
	if err != nil {
		return err
	}

	c.connMu.Lock()
	c.conn = conn
	c.connMu.Unlock()
	c.connected.Store(true)

	defer func() {
		c.connected.Store(false)
		c.connMu.Lock()
		if c.conn == conn {
			c.conn = nil
		}
		c.connMu.Unlock()
		_ = conn.Close()
		c.failAllPending("IPC connection closed")
	}()

	readDone := make(chan error, 1)
	go func() {
		readDone <- c.readLoop(conn)
	}()

	// Perform llbot.hello handshake
	var helloResp struct {
		OK         bool               `json:"ok"`
		InstanceID string             `json:"instanceId"`
		Bots       []LLBotBotSnapshot `json:"bots"`
	}
	helloParams := map[string]any{
		"protocolVersion": "1.0",
		"coreVersion":     VERSION.String(),
		"pid":             os.Getpid(),
		"webuiAddr":       c.dm.ServeAddress,
		"capabilities":    []string{"sync-execute", "forward", "referrer", "dice-roll", "dice-execute"},
	}
	if err := c.Call("llbot.hello", helloParams, &helloResp); err != nil {
		return fmt.Errorf("llbot.hello failed: %w", err)
	}
	c.syncBots(helloResp.Bots)

	select {
	case <-ctx.Done():
		return ctx.Err()
	case err := <-readDone:
		return err
	}
}

func (c *LLBotIPCClient) readLoop(conn *websocket.Conn) error {
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		var frame llbotRPCFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			continue
		}

		// Response to a Core -> Host request
		if frame.Method == "" && len(frame.ID) > 0 {
			key := string(frame.ID)
			c.pendingMu.Lock()
			ch, ok := c.pending[key]
			if ok {
				delete(c.pending, key)
			}
			c.pendingMu.Unlock()
			if ok {
				ch <- frame
			}
			continue
		}

		// Incoming Host -> Core request or notification
		if frame.Method != "" {
			go c.dispatchIncoming(frame)
		}
	}
}

func (c *LLBotIPCClient) writeJSON(v any) error {
	c.connMu.RLock()
	conn := c.conn
	c.connMu.RUnlock()
	if conn == nil {
		return errors.New("IPC not connected")
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return conn.WriteJSON(v)
}

func (c *LLBotIPCClient) Call(method string, params any, out any) error {
	idNum := c.nextID.Add(1)
	idRaw, _ := json.Marshal(fmt.Sprintf("go-%d", idNum))
	key := string(idRaw)

	ch := make(chan llbotRPCFrame, 1)
	c.pendingMu.Lock()
	c.pending[key] = ch
	c.pendingMu.Unlock()

	paramsRaw, err := json.Marshal(params)
	if err != nil {
		c.pendingMu.Lock()
		delete(c.pending, key)
		c.pendingMu.Unlock()
		return err
	}

	req := llbotRPCFrame{
		JSONRPC: "2.0",
		ID:      idRaw,
		Method:  method,
		Params:  paramsRaw,
	}
	if err := c.writeJSON(req); err != nil {
		c.pendingMu.Lock()
		delete(c.pending, key)
		c.pendingMu.Unlock()
		return err
	}

	select {
	case resp := <-ch:
		if resp.Error != nil {
			return fmt.Errorf("rpc error %d: %s", resp.Error.Code, resp.Error.Message)
		}
		if out != nil && len(resp.Result) > 0 {
			return json.Unmarshal(resp.Result, out)
		}
		return nil
	case <-time.After(15 * time.Second):
		c.pendingMu.Lock()
		delete(c.pending, key)
		c.pendingMu.Unlock()
		return fmt.Errorf("rpc call %s timed out", method)
	}
}

func (c *LLBotIPCClient) failAllPending(reason string) {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for k, ch := range c.pending {
		ch <- llbotRPCFrame{
			JSONRPC: "2.0",
			Error:   &llbotRPCError{Code: -32000, Message: reason},
		}
		delete(c.pending, k)
	}
}

func (c *LLBotIPCClient) replyOK(id json.RawMessage, result any) {
	if len(id) == 0 {
		return
	}
	raw, err := json.Marshal(result)
	if err != nil {
		c.replyErr(id, -32603, err.Error())
		return
	}
	_ = c.writeJSON(llbotRPCFrame{
		JSONRPC: "2.0",
		ID:      id,
		Result:  raw,
	})
}

func (c *LLBotIPCClient) replyErr(id json.RawMessage, code int, msg string) {
	if len(id) == 0 {
		return
	}
	_ = c.writeJSON(llbotRPCFrame{
		JSONRPC: "2.0",
		ID:      id,
		Error:   &llbotRPCError{Code: code, Message: msg},
	})
}

func (c *LLBotIPCClient) dispatchIncoming(frame llbotRPCFrame) {
	switch frame.Method {
	case "core.ping":
		c.replyOK(frame.ID, map[string]any{"ts": time.Now().UnixMilli()})

	case "core.shutdown":
		var p struct {
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(frame.Params, &p)
		c.replyOK(frame.ID, map[string]any{"ok": true})
		if c.onShutdown != nil {
			go c.onShutdown(p.Reason)
		}

	case "bot.sync":
		var p struct {
			Bots []LLBotBotSnapshot `json:"bots"`
		}
		if err := json.Unmarshal(frame.Params, &p); err == nil {
			c.syncBots(p.Bots)
		}
		c.replyOK(frame.ID, map[string]any{"ok": true})

	case "event.message":
		var p llbotInboundMessage
		if err := json.Unmarshal(frame.Params, &p); err != nil {
			c.replyErr(frame.ID, -32602, "invalid event.message params: "+err.Error())
			return
		}
		res := c.handleInboundMessage(&p)
		c.replyOK(frame.ID, res)

	case "event.notice":
		var p llbotInboundNotice
		if err := json.Unmarshal(frame.Params, &p); err == nil {
			c.handleInboundNotice(&p)
		}

	case "dice.status":
		c.replyOK(frame.ID, c.buildStatus())

	case "dice.roll":
		var p struct {
			Expr    string `json:"expr"`
			Context struct {
				BotSid  string `json:"botSid"`
				GroupID string `json:"groupId"`
				UserID  string `json:"userId"`
			} `json:"context"`
		}
		if err := json.Unmarshal(frame.Params, &p); err != nil {
			c.replyErr(frame.ID, -32602, "invalid dice.roll params: "+err.Error())
			return
		}
		c.replyOK(frame.ID, c.handleDiceRoll(p.Expr))

	case "dice.execute":
		var p struct {
			BotSid   string `json:"botSid"`
			GroupID  string `json:"groupId"`
			UserID   string `json:"userId"`
			Nickname string `json:"nickname"`
			Message  string `json:"message"`
		}
		if err := json.Unmarshal(frame.Params, &p); err != nil {
			c.replyErr(frame.ID, -32602, "invalid dice.execute params: "+err.Error())
			return
		}
		c.replyOK(frame.ID, c.handleDiceExecute(p.GroupID, p.UserID, p.Nickname, p.Message))

	default:
		c.replyErr(frame.ID, -32601, "method not found: "+frame.Method)
	}
}

func (c *LLBotIPCClient) ensureEndpoint(bot LLBotBotSnapshot) *EndPointInfo {
	d := c.dm.GetDice()
	if d == nil || d.ImSession == nil {
		return nil
	}

	sealPlatform := llbotPlatformToSeal(bot.Platform)
	userID := llbotFormatUserID(sealPlatform, bot.SelfID)

	c.epMu.Lock()
	defer c.epMu.Unlock()

	ep, exists := c.endpoints[bot.Sid]
	if !exists {
		adapter := &PlatformAdapterLLBot{
			BotSid:   bot.Sid,
			Platform: bot.Platform,
			SelfID:   bot.SelfID,
			client:   c,
		}
		ep = &EndPointInfo{
			EndPointInfoBase: EndPointInfoBase{
				ID:           uuid.NewString(),
				Nickname:     bot.Nickname,
				UserID:       userID,
				Platform:     sealPlatform,
				ProtocolType: "llbot",
				Enable:       true,
				Session:      d.ImSession,
			},
			Adapter: adapter,
		}
		adapter.EndPoint = ep
		c.endpoints[bot.Sid] = ep
		d.ImSession.EndPoints = append(d.ImSession.EndPoints, ep)
	}

	ep.Nickname = bot.Nickname
	ep.UserID = userID
	ep.Platform = sealPlatform
	if bot.Online {
		ep.State = StateConnected
	} else {
		ep.State = StateDisconnected
	}
	return ep
}

func (c *LLBotIPCClient) syncBots(bots []LLBotBotSnapshot) {
	seen := make(map[string]struct{}, len(bots))
	for _, b := range bots {
		seen[b.Sid] = struct{}{}
		c.ensureEndpoint(b)
	}

	c.epMu.Lock()
	for sid, ep := range c.endpoints {
		if _, ok := seen[sid]; !ok {
			ep.State = StateDisconnected
		}
	}
	c.epMu.Unlock()
}

func (c *LLBotIPCClient) handleInboundMessage(p *llbotInboundMessage) map[string]any {
	d := c.dm.GetDice()
	if d == nil || d.ImSession == nil {
		return map[string]any{"handled": false, "replyCount": 0}
	}

	ep := c.ensureEndpoint(LLBotBotSnapshot{
		Sid:      p.BotSid,
		Platform: p.Platform,
		SelfID:   p.SelfID,
		Nickname: p.SelfID,
		Online:   true,
	})
	if ep == nil {
		return map[string]any{"handled": false, "replyCount": 0}
	}

	adapter, ok := ep.Adapter.(*PlatformAdapterLLBot)
	if !ok {
		return map[string]any{"handled": false, "replyCount": 0}
	}

	sealPlatform := ep.Platform
	msgType := p.MessageType
	if msgType != "private" {
		msgType = "group"
	}

	groupID := ""
	targetKey := ""
	if msgType == "group" {
		rawGroup := p.GroupID
		if rawGroup == "" {
			rawGroup = p.ChannelID
		}
		groupID = llbotFormatGroupID(sealPlatform, rawGroup)
		targetKey = "group:" + rawGroup
	} else {
		targetKey = "private:" + p.Sender.UserID
	}

	groupRole := p.Sender.GroupRole
	if groupRole == "member" {
		groupRole = ""
	}

	msg := &Message{
		Time:        p.Timestamp,
		MessageType: msgType,
		GroupID:     groupID,
		GuildID:     p.GuildID,
		ChannelID:   p.ChannelID,
		GroupName:   p.GroupName,
		Platform:    sealPlatform,
		RawID:       p.MessageID,
		Message:     p.RawText,
		Segment:     llbotWireToSealElements(p.Elements),
		Sender: SenderBase{
			UserID:    llbotFormatUserID(sealPlatform, p.Sender.UserID),
			Nickname:  p.Sender.Nickname,
			IsRobot:   p.Sender.IsRobot,
			GroupRole: groupRole,
		},
	}

	beforeCmds := ep.CmdExecutedNum
	scope := adapter.beginExec(targetKey, p.ReferrerKey)
	ep.Session.Execute(ep, msg, true)
	replyCount := adapter.endExec(scope)

	handled := replyCount > 0 || ep.CmdExecutedNum > beforeCmds
	return map[string]any{
		"handled":    handled,
		"replyCount": replyCount,
	}
}

func (c *LLBotIPCClient) handleInboundNotice(p *llbotInboundNotice) {
	d := c.dm.GetDice()
	if d == nil || d.ImSession == nil {
		return
	}

	c.epMu.RLock()
	ep := c.endpoints[p.BotSid]
	c.epMu.RUnlock()
	if ep == nil {
		return
	}

	sealPlatform := ep.Platform
	groupID := llbotFormatGroupID(sealPlatform, p.GroupID)
	userID := llbotFormatUserID(sealPlatform, p.UserID)

	mctx := &MsgContext{
		Dice:        d,
		EndPoint:    ep,
		Session:     d.ImSession,
		MessageType: "group",
	}

	switch p.Type {
	case "guild-added":
		d.ImSession.OnGroupJoined(mctx, &Message{
			Time:        p.Timestamp,
			MessageType: "group",
			GroupID:     groupID,
			Platform:    sealPlatform,
			Sender: SenderBase{
				UserID: llbotFormatUserID(sealPlatform, p.OperatorID),
			},
		})
	case "guild-removed":
		d.ImSession.OnGroupLeave(mctx, &events.GroupLeaveEvent{
			GroupID:    groupID,
			UserID:     userID,
			OperatorID: llbotFormatUserID(sealPlatform, p.OperatorID),
		})
	case "poke":
		d.ImSession.OnPoke(mctx, &events.PokeEvent{
			GroupID:   groupID,
			SenderID:  userID,
			TargetID:  ep.UserID,
			IsPrivate: groupID == "",
		})
	}
}

func (c *LLBotIPCClient) buildStatus() map[string]any {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)

	c.epMu.RLock()
	eps := make([]map[string]any, 0, len(c.endpoints))
	for sid, ep := range c.endpoints {
		eps = append(eps, map[string]any{
			"id":             ep.ID,
			"botSid":         sid,
			"platform":       ep.Platform,
			"userId":         ep.UserID,
			"nickname":       ep.Nickname,
			"state":          int(ep.State),
			"cmdExecutedNum": ep.CmdExecutedNum,
		})
	}
	c.epMu.RUnlock()

	return map[string]any{
		"ready":       c.dm.IsReady,
		"coreVersion": VERSION.String(),
		"uptimeSec":   int64(time.Since(c.bootTime).Seconds()),
		"memoryAlloc": mem.Alloc,
		"endpoints":   eps,
	}
}

func (c *LLBotIPCClient) handleDiceRoll(expr string) map[string]any {
	d := c.dm.GetDice()
	if d == nil {
		return map[string]any{"ok": false, "result": "", "detail": "", "error": "dice not initialized"}
	}
	mctx := &MsgContext{
		Dice:    d,
		Session: d.ImSession,
	}
	res, detail, err := VMValueNewComputed(expr).ComputedExecute(mctx, 0)
	if err != nil {
		return map[string]any{
			"ok":     false,
			"result": "",
			"detail": detail,
			"error":  err.Error(),
		}
	}
	out := map[string]any{
		"ok":     true,
		"result": res.ToString(),
		"detail": detail,
	}
	if v, ok := res.ReadInt64(); ok {
		out["value"] = v
	}
	return out
}

func (c *LLBotIPCClient) handleDiceExecute(groupID, userID, nickname, text string) map[string]any {
	d := c.dm.GetDice()
	if d == nil || d.ImSession == nil {
		return map[string]any{"handled": false, "replies": []string{}}
	}

	capture := &llbotCaptureAdapter{
		notifyCh: make(chan struct{}, 8),
	}
	ep := &EndPointInfo{
		EndPointInfoBase: EndPointInfoBase{
			ID:           "llbot-rpc-exec",
			Nickname:     "SealDice",
			UserID:       "UI:1000",
			Platform:     "UI",
			ProtocolType: "llbot",
			Enable:       true,
			State:        StateConnected,
			Session:      d.ImSession,
		},
		Adapter: capture,
	}
	capture.EndPoint = ep

	msgType := "private"
	normGroup := ""
	if groupID != "" {
		msgType = "group"
		normGroup = "UI-Group:" + groupID
	}
	if nickname == "" {
		nickname = userID
	}

	msg := &Message{
		Time:        time.Now().Unix(),
		MessageType: msgType,
		GroupID:     normGroup,
		Platform:    "UI",
		Message:     text,
		Sender: SenderBase{
			UserID:   "UI:" + userID,
			Nickname: nickname,
		},
	}

	beforeCmds := ep.CmdExecutedNum
	d.ImSession.Execute(ep, msg, true)

	// ReplyToSender dispatches in a goroutine via panicHandler.Once; wait briefly for delivery.
	if ep.CmdExecutedNum > beforeCmds {
		select {
		case <-capture.notifyCh:
			time.Sleep(30 * time.Millisecond)
		case <-time.After(1 * time.Second):
		}
	} else {
		select {
		case <-capture.notifyCh:
			time.Sleep(30 * time.Millisecond)
		case <-time.After(80 * time.Millisecond):
		}
	}

	capture.mu.Lock()
	replies := append([]string(nil), capture.replies...)
	capture.mu.Unlock()

	return map[string]any{
		"handled": len(replies) > 0 || ep.CmdExecutedNum > beforeCmds,
		"replies": replies,
	}
}
