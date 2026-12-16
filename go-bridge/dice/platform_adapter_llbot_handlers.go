package dice

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"sealdice-core/dice/events"
	"sealdice-core/message"
)

const (
	executeReplyTimeout = 1 * time.Second
	executeIdleTimeout  = 80 * time.Millisecond
	executeSettleDelay  = 30 * time.Millisecond
	captureChannelSize  = 8

	groupRoleMember        = "member"
	noticeTypeGuildAdded   = "guild-added"
	noticeTypeGuildRemoved = "guild-removed"
	noticeTypePoke         = "poke"

	captureEndpointID     = "llbot-rpc-exec"
	captureEndpointNick   = "SealDice"
	captureEndpointUserID = "UI:1000"
	capturePlatformUI     = "UI"
	captureGroupPrefix    = "UI-Group:"
	captureUserPrefix     = "UI:"
)

type llbotShutdownParams struct {
	Reason string `json:"reason"`
}

type llbotBotSyncParams struct {
	Bots []LLBotBotSnapshot `json:"bots"`
}

type llbotDiceRollParams struct {
	Expr string `json:"expr"`
}

type llbotDiceExecuteParams struct {
	GroupID  string `json:"groupId"`
	UserID   string `json:"userId"`
	Nickname string `json:"nickname"`
	Message  string `json:"message"`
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
	Timestamp   int64              `json:"timestamp"`
	RawText     string             `json:"rawText"`
	Elements    []LLBotWireElement `json:"elements"`
	ReferrerKey string             `json:"referrerKey"`
}

type llbotInboundNotice struct {
	BotSid     string `json:"botSid"`
	Type       string `json:"type"`
	GroupID    string `json:"groupId"`
	UserID     string `json:"userId"`
	OperatorID string `json:"operatorId"`
	Timestamp  int64  `json:"timestamp"`
}

func (c *LLBotIPCClient) dispatchIncoming(frame llbotRPCFrame) {
	switch frame.Method {
	case rpcMethodCoreShutdown:
		params, _ := decodeRPCParams[llbotShutdownParams](frame.Params)
		c.replyOK(frame.ID, map[string]any{"isOk": true})
		if c.onShutdown != nil {
			go c.onShutdown(params.Reason)
		}

	case rpcMethodBotSync:
		params, err := decodeRPCParams[llbotBotSyncParams](frame.Params)
		if err != nil {
			c.replyErr(frame.ID, rpcErrInvalidParams, "invalid bot.sync params: "+err.Error())
			return
		}
		c.syncBots(params.Bots)
		c.replyOK(frame.ID, map[string]any{"isOk": true})

	case rpcMethodEventMessage:
		params, err := decodeRPCParams[llbotInboundMessage](frame.Params)
		if err != nil {
			c.replyErr(frame.ID, rpcErrInvalidParams, "invalid event.message params: "+err.Error())
			return
		}
		c.replyOK(frame.ID, c.handleInboundMessage(&params))

	case rpcMethodEventNotice:
		params, err := decodeRPCParams[llbotInboundNotice](frame.Params)
		if err == nil {
			c.handleInboundNotice(&params)
		}

	case rpcMethodDiceStatus:
		c.replyOK(frame.ID, c.buildStatus())

	case rpcMethodDiceRoll:
		params, err := decodeRPCParams[llbotDiceRollParams](frame.Params)
		if err != nil {
			c.replyErr(frame.ID, rpcErrInvalidParams, "invalid dice.roll params: "+err.Error())
			return
		}
		c.replyOK(frame.ID, c.handleDiceRoll(params.Expr))

	case rpcMethodDiceExecute:
		params, err := decodeRPCParams[llbotDiceExecuteParams](frame.Params)
		if err != nil {
			c.replyErr(frame.ID, rpcErrInvalidParams, "invalid dice.execute params: "+err.Error())
			return
		}
		c.replyOK(frame.ID, c.handleDiceExecute(params))

	default:
		c.replyErr(frame.ID, rpcErrMethodNotFound, "method not found: "+frame.Method)
	}
}

func buildSealInboundMessage(inbound *llbotInboundMessage, sealPlatform string) (*Message, string) {
	msgType := inbound.MessageType
	if msgType != targetTypePrivate {
		msgType = targetTypeGroup
	}

	groupID := ""
	targetKey := ""
	if msgType == targetTypeGroup {
		rawGroup := inbound.GroupID
		if rawGroup == "" {
			rawGroup = inbound.ChannelID
		}
		groupID = llbotFormatGroupID(sealPlatform, rawGroup)
		targetKey = llbotFormatTargetKey(targetTypeGroup, rawGroup)
	} else {
		targetKey = llbotFormatTargetKey(targetTypePrivate, inbound.Sender.UserID)
	}

	groupRole := inbound.Sender.GroupRole
	if groupRole == groupRoleMember {
		groupRole = ""
	}

	msg := &Message{
		Time:        inbound.Timestamp,
		MessageType: msgType,
		GroupID:     groupID,
		GuildID:     inbound.GuildID,
		ChannelID:   inbound.ChannelID,
		GroupName:   inbound.GroupName,
		Platform:    sealPlatform,
		RawID:       inbound.MessageID,
		Message:     inbound.RawText,
		Segment:     llbotWireToSealElements(inbound.Elements),
		Sender: SenderBase{
			UserID:    llbotFormatUserID(sealPlatform, inbound.Sender.UserID),
			Nickname:  inbound.Sender.Nickname,
			IsRobot:   inbound.Sender.IsRobot,
			GroupRole: groupRole,
		},
	}
	return msg, targetKey
}

func (c *LLBotIPCClient) handleInboundMessage(inbound *llbotInboundMessage) map[string]any {
	diceInstance := c.dm.GetDice()
	if diceInstance == nil || diceInstance.ImSession == nil {
		return map[string]any{"isHandled": false, "replyCount": 0}
	}

	// Pass empty Nickname so inbound messages never overwrite the real bot nickname synced via bot.sync.
	endpoint := c.ensureEndpointForDice(diceInstance, LLBotBotSnapshot{
		Sid:      inbound.BotSid,
		Platform: inbound.Platform,
		SelfID:   inbound.SelfID,
		Nickname: "",
		IsOnline: true,
	}, true)

	adapter, ok := endpoint.Adapter.(*PlatformAdapterLLBot)
	if !ok {
		return map[string]any{"isHandled": false, "replyCount": 0}
	}

	msg, targetKey := buildSealInboundMessage(inbound, endpoint.Platform)

	adapter.execMu.Lock()
	defer adapter.execMu.Unlock()

	beforeCmds := endpoint.CmdExecutedNum
	scope := adapter.beginExec(targetKey, inbound.ReferrerKey)
	endpoint.Session.Execute(endpoint, msg, true)
	replyCount := adapter.endExec(scope)

	isHandled := replyCount > 0 || endpoint.CmdExecutedNum > beforeCmds
	return map[string]any{
		"isHandled":  isHandled,
		"replyCount": replyCount,
	}
}

func (c *LLBotIPCClient) handleInboundNotice(notice *llbotInboundNotice) {
	diceInstance := c.dm.GetDice()
	if diceInstance == nil || diceInstance.ImSession == nil {
		return
	}

	c.epMu.RLock()
	endpoint := c.endpoints[notice.BotSid]
	c.epMu.RUnlock()
	if endpoint == nil {
		return
	}

	sealPlatform := endpoint.Platform
	groupID := llbotFormatGroupID(sealPlatform, notice.GroupID)
	userID := llbotFormatUserID(sealPlatform, notice.UserID)

	msgCtx := &MsgContext{
		Dice:        diceInstance,
		EndPoint:    endpoint,
		Session:     diceInstance.ImSession,
		MessageType: targetTypeGroup,
	}

	switch notice.Type {
	case noticeTypeGuildAdded:
		diceInstance.ImSession.OnGroupJoined(msgCtx, &Message{
			Time:        notice.Timestamp,
			MessageType: targetTypeGroup,
			GroupID:     groupID,
			Platform:    sealPlatform,
			Sender: SenderBase{
				UserID: llbotFormatUserID(sealPlatform, notice.OperatorID),
			},
		})
	case noticeTypeGuildRemoved:
		diceInstance.ImSession.OnGroupLeave(msgCtx, &events.GroupLeaveEvent{
			GroupID:    groupID,
			UserID:     userID,
			OperatorID: llbotFormatUserID(sealPlatform, notice.OperatorID),
		})
	case noticeTypePoke:
		diceInstance.ImSession.OnPoke(msgCtx, &events.PokeEvent{
			GroupID:   groupID,
			SenderID:  userID,
			TargetID:  endpoint.UserID,
			IsPrivate: groupID == "",
		})
	}
}

func (c *LLBotIPCClient) handleDiceRoll(expr string) map[string]any {
	diceInstance := c.dm.GetDice()
	if diceInstance == nil {
		return map[string]any{"isOk": false, "result": "", "detail": "", "error": "dice not initialized"}
	}
	msgCtx := &MsgContext{
		Dice:    diceInstance,
		Session: diceInstance.ImSession,
	}
	evalResult, detail, err := VMValueNewComputed(expr).ComputedExecute(msgCtx, 0)
	if err != nil {
		return map[string]any{
			"isOk":   false,
			"result": "",
			"detail": detail,
			"error":  err.Error(),
		}
	}
	response := map[string]any{
		"isOk":   true,
		"result": evalResult.ToString(),
		"detail": detail,
	}
	if intVal, hasInt := evalResult.ReadInt64(); hasInt {
		response["value"] = intVal
	}
	return response
}

func newCaptureEndpoint(diceInstance *Dice) (*EndPointInfo, *llbotCaptureAdapter) {
	capture := &llbotCaptureAdapter{
		notifyCh: make(chan struct{}, captureChannelSize),
	}
	endpoint := &EndPointInfo{
		EndPointInfoBase: EndPointInfoBase{
			ID:           captureEndpointID,
			Nickname:     captureEndpointNick,
			UserID:       captureEndpointUserID,
			Platform:     capturePlatformUI,
			ProtocolType: llbotProtocolType,
			Enable:       true,
			State:        StateConnected,
			Session:      diceInstance.ImSession,
		},
		Adapter: capture,
	}
	capture.EndPoint = endpoint
	return endpoint, capture
}

func buildCaptureMessage(params llbotDiceExecuteParams) *Message {
	msgType := targetTypePrivate
	normGroup := ""
	if params.GroupID != "" {
		msgType = targetTypeGroup
		normGroup = captureGroupPrefix + params.GroupID
	}
	nickname := params.Nickname
	if nickname == "" {
		nickname = params.UserID
	}
	return &Message{
		Time:        time.Now().Unix(),
		MessageType: msgType,
		GroupID:     normGroup,
		Platform:    capturePlatformUI,
		Message:     params.Message,
		Sender: SenderBase{
			UserID:   captureUserPrefix + params.UserID,
			Nickname: nickname,
		},
	}
}

func (c *LLBotIPCClient) handleDiceExecute(params llbotDiceExecuteParams) map[string]any {
	diceInstance := c.dm.GetDice()
	if diceInstance == nil || diceInstance.ImSession == nil {
		return map[string]any{"isHandled": false, "replies": []string{}}
	}

	endpoint, capture := newCaptureEndpoint(diceInstance)
	msg := buildCaptureMessage(params)

	beforeCmds := endpoint.CmdExecutedNum
	diceInstance.ImSession.Execute(endpoint, msg, true)

	// ReplyToSender dispatches in a goroutine via panicHandler.Once; wait briefly for delivery.
	waitTimeout := executeIdleTimeout
	if endpoint.CmdExecutedNum > beforeCmds {
		waitTimeout = executeReplyTimeout
	}
	timer := time.NewTimer(waitTimeout)
	select {
	case <-capture.notifyCh:
		timer.Stop()
		time.Sleep(executeSettleDelay)
	case <-timer.C:
	}

	capture.mu.Lock()
	replies := append([]string(nil), capture.replies...)
	capture.mu.Unlock()

	return map[string]any{
		"isHandled": len(replies) > 0 || endpoint.CmdExecutedNum > beforeCmds,
		"replies":   replies,
	}
}

// llbotCaptureAdapter is a lightweight in-memory adapter used by `dice.execute` service calls.
type llbotCaptureAdapter struct {
	EndPoint *EndPointInfo
	mu       sync.Mutex
	replies  []string
	notifyCh chan struct{}
}

var _ PlatformAdapter = (*llbotCaptureAdapter)(nil)

func (a *llbotCaptureAdapter) appendReply(text string) {
	if text == "" {
		return
	}
	a.mu.Lock()
	a.replies = append(a.replies, text)
	a.mu.Unlock()
	select {
	case a.notifyCh <- struct{}{}:
	default:
	}
}

func (a *llbotCaptureAdapter) Serve() int                                     { return 0 }
func (a *llbotCaptureAdapter) DoRelogin() bool                                { return false }
func (a *llbotCaptureAdapter) SetEnable(_ bool)                               {}
func (a *llbotCaptureAdapter) QuitGroup(_ *MsgContext, _ string)              {}
func (a *llbotCaptureAdapter) SetGroupCardName(_ *MsgContext, _ string)       {}
func (a *llbotCaptureAdapter) MemberBan(_ string, _ string, _ int64)          {}
func (a *llbotCaptureAdapter) MemberKick(_ string, _ string)                  {}
func (a *llbotCaptureAdapter) GetGroupInfoAsync(_ string)                     {}
func (a *llbotCaptureAdapter) EditMessage(_ *MsgContext, _, _ string)         {}
func (a *llbotCaptureAdapter) RecallMessage(_ *MsgContext, _ string)          {}
func (a *llbotCaptureAdapter) SendFileToPerson(_ *MsgContext, _, _, _ string) {}
func (a *llbotCaptureAdapter) SendFileToGroup(_ *MsgContext, _, _, _ string)  {}

func (a *llbotCaptureAdapter) SendToPerson(_ *MsgContext, _, text, _ string) {
	a.appendReply(text)
}

func (a *llbotCaptureAdapter) SendToGroup(_ *MsgContext, _, text, _ string) {
	a.appendReply(text)
}

func (a *llbotCaptureAdapter) SendSegmentToGroup(_ *MsgContext, _ string, msg []message.IMessageElement, _ string) {
	var builder strings.Builder
	for _, element := range msg {
		if textElement, ok := element.(*message.TextElement); ok {
			builder.WriteString(textElement.Content)
		} else {
			fmt.Fprintf(&builder, "[%v]", element.Type())
		}
	}
	a.appendReply(builder.String())
}

func (a *llbotCaptureAdapter) SendSegmentToPerson(ctx *MsgContext, userID string, msg []message.IMessageElement, flag string) {
	a.SendSegmentToGroup(ctx, userID, msg, flag)
}
