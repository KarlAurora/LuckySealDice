package dice

import (
	"fmt"
	"sync"
	"sync/atomic"

	"sealdice-core/message"
)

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

	scopeMu     sync.RWMutex
	activeScope *llbotExecScope
	refByTarget map[string]string
}

var (
	_ PlatformAdapter  = (*PlatformAdapterLLBot)(nil)
	_ forwardMsgSender = (*PlatformAdapterLLBot)(nil)
)

func (pa *PlatformAdapterLLBot) beginExec(targetKey, referrerKey string) *llbotExecScope {
	scope := &llbotExecScope{referrerKey: referrerKey}
	pa.scopeMu.Lock()
	pa.activeScope = scope
	if referrerKey != "" && targetKey != "" {
		if pa.refByTarget == nil {
			pa.refByTarget = make(map[string]string)
		}
		pa.refByTarget[targetKey] = referrerKey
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
	ref := ""
	if scope != nil {
		scope.replyCount.Add(1)
		ref = scope.referrerKey
	}
	if ref == "" && targetKey != "" && pa.refByTarget != nil {
		ref = pa.refByTarget[targetKey]
	}
	pa.scopeMu.RUnlock()
	return ref
}

func (pa *PlatformAdapterLLBot) Serve() int {
	// Managed by LLBotIPCClient lifecycle; no standalone loop required.
	if pa.EndPoint != nil && pa.client != nil && pa.client.IsConnected() {
		pa.EndPoint.State = StateConnected
	}
	return 0
}

func (pa *PlatformAdapterLLBot) DoRelogin() bool {
	return pa.client != nil && pa.client.IsConnected()
}

func (pa *PlatformAdapterLLBot) SetEnable(enable bool) {
	if pa.EndPoint == nil {
		return
	}
	pa.EndPoint.Enable = enable
	if enable && pa.client != nil && pa.client.IsConnected() {
		pa.EndPoint.State = StateConnected
	} else {
		pa.EndPoint.State = StateDisconnected
	}
}

func (pa *PlatformAdapterLLBot) notifyMessageSent(ctx *MsgContext, msgType, targetID, text, flag string) {
	if pa.EndPoint == nil || pa.EndPoint.Session == nil || ctx == nil {
		return
	}
	msg := &Message{
		MessageType: msgType,
		Platform:    pa.EndPoint.Platform,
		Message:     text,
		Sender: SenderBase{
			UserID:   pa.EndPoint.UserID,
			Nickname: pa.EndPoint.Nickname,
			IsRobot:  true,
		},
	}
	if msgType == "group" {
		msg.GroupID = targetID
	}
	pa.EndPoint.Session.OnMessageSend(ctx, msg, flag)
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
	rawTarget := llbotExtractRawID(targetID)
	referrerKey := pa.recordReplyAndReferrer(targetType + ":" + rawTarget)

	params := map[string]any{
		"botSid":     pa.BotSid,
		"targetType": targetType,
		"targetId":   rawTarget,
		"flag":       flag,
	}
	if text != "" {
		params["text"] = text
	}
	if len(elements) > 0 {
		params["elements"] = elements
	}
	if referrerKey != "" {
		params["referrerKey"] = referrerKey
	}

	var resp struct {
		MessageIDs []string `json:"messageIds"`
	}
	if err := pa.client.Call("action.sendMessage", params, &resp); err != nil {
		if pa.EndPoint != nil && pa.EndPoint.Session != nil && pa.EndPoint.Session.Parent != nil {
			pa.EndPoint.Session.Parent.Logger.Warnf("[LLBot] action.sendMessage failed: %v", err)
		}
		return
	}
	pa.notifyMessageSent(ctx, targetType, targetID, text, flag)
}

func (pa *PlatformAdapterLLBot) SendToPerson(ctx *MsgContext, userID string, text string, flag string) {
	pa.sendAction(ctx, "private", userID, text, nil, flag)
}

func (pa *PlatformAdapterLLBot) SendToGroup(ctx *MsgContext, groupID string, text string, flag string) {
	pa.sendAction(ctx, "group", groupID, text, nil, flag)
}

func (pa *PlatformAdapterLLBot) SendSegmentToGroup(ctx *MsgContext, groupID string, msg []message.IMessageElement, flag string) {
	pa.sendAction(ctx, "group", groupID, "", sealElementsToLLBotWire(msg), flag)
}

func (pa *PlatformAdapterLLBot) SendSegmentToPerson(ctx *MsgContext, userID string, msg []message.IMessageElement, flag string) {
	pa.sendAction(ctx, "private", userID, "", sealElementsToLLBotWire(msg), flag)
}

func (pa *PlatformAdapterLLBot) sendForward(targetType, targetID string, nodes []forwardNode) bool {
	if pa.client == nil || len(nodes) == 0 {
		return false
	}
	rawTarget := llbotExtractRawID(targetID)
	referrerKey := pa.recordReplyAndReferrer(targetType + ":" + rawTarget)

	wireNodes := make([]map[string]string, 0, len(nodes))
	for _, n := range nodes {
		wireNodes = append(wireNodes, map[string]string{
			"name":    n.Data.Name,
			"uin":     n.Data.Uin,
			"content": n.Data.Content,
		})
	}
	params := map[string]any{
		"botSid":     pa.BotSid,
		"targetType": targetType,
		"targetId":   rawTarget,
		"nodes":      wireNodes,
	}
	if referrerKey != "" {
		params["referrerKey"] = referrerKey
	}

	var resp struct {
		OK bool `json:"ok"`
	}
	if err := pa.client.Call("action.sendForward", params, &resp); err != nil {
		return false
	}
	return resp.OK
}

func (pa *PlatformAdapterLLBot) SendGroupForwardMsg(_ *MsgContext, groupID string, nodes []forwardNode) bool {
	return pa.sendForward("group", groupID, nodes)
}

func (pa *PlatformAdapterLLBot) SendPrivateForwardMsg(_ *MsgContext, userID string, nodes []forwardNode) bool {
	return pa.sendForward("private", userID, nodes)
}

func (pa *PlatformAdapterLLBot) SendFileToPerson(_ *MsgContext, userID string, path string, _ string) {
	if pa.client == nil {
		return
	}
	rawTarget := llbotExtractRawID(userID)
	referrerKey := pa.recordReplyAndReferrer("private:" + rawTarget)
	_ = pa.client.Call("action.sendFile", map[string]any{
		"botSid":      pa.BotSid,
		"targetType":  "private",
		"targetId":    rawTarget,
		"path":        path,
		"referrerKey": referrerKey,
	}, nil)
}

func (pa *PlatformAdapterLLBot) SendFileToGroup(_ *MsgContext, groupID string, path string, _ string) {
	if pa.client == nil {
		return
	}
	rawTarget := llbotExtractRawID(groupID)
	referrerKey := pa.recordReplyAndReferrer("group:" + rawTarget)
	_ = pa.client.Call("action.sendFile", map[string]any{
		"botSid":      pa.BotSid,
		"targetType":  "group",
		"targetId":    rawTarget,
		"path":        path,
		"referrerKey": referrerKey,
	}, nil)
}

func (pa *PlatformAdapterLLBot) SetGroupCardName(ctx *MsgContext, name string) {
	if pa.client == nil || ctx == nil || ctx.Group == nil || ctx.Player == nil {
		return
	}
	_ = pa.client.Call("action.setGroupCard", map[string]any{
		"botSid":   pa.BotSid,
		"groupId":  llbotExtractRawID(ctx.Group.GroupID),
		"userId":   llbotExtractRawID(ctx.Player.UserID),
		"cardName": name,
	}, nil)
}

func (pa *PlatformAdapterLLBot) QuitGroup(_ *MsgContext, id string) {
	if pa.client == nil {
		return
	}
	_ = pa.client.Call("action.quitGroup", map[string]any{
		"botSid":  pa.BotSid,
		"groupId": llbotExtractRawID(id),
	}, nil)
}

func (pa *PlatformAdapterLLBot) MemberBan(groupID string, userID string, duration int64) {
	if pa.client == nil {
		return
	}
	_ = pa.client.Call("action.memberBan", map[string]any{
		"botSid":      pa.BotSid,
		"groupId":     llbotExtractRawID(groupID),
		"userId":      llbotExtractRawID(userID),
		"durationSec": duration,
	}, nil)
}

func (pa *PlatformAdapterLLBot) MemberKick(groupID string, userID string) {
	if pa.client == nil {
		return
	}
	_ = pa.client.Call("action.memberKick", map[string]any{
		"botSid":  pa.BotSid,
		"groupId": llbotExtractRawID(groupID),
		"userId":  llbotExtractRawID(userID),
	}, nil)
}

func (pa *PlatformAdapterLLBot) GetGroupInfoAsync(groupID string) {
	if pa.client == nil || pa.EndPoint == nil || pa.EndPoint.Session == nil || pa.EndPoint.Session.Parent == nil {
		return
	}
	d := pa.EndPoint.Session.Parent
	rawGroupID := llbotExtractRawID(groupID)
	go func() {
		var resp struct {
			GroupID   string `json:"groupId"`
			GroupName string `json:"groupName"`
		}
		if err := pa.client.Call("action.getGroupInfo", map[string]any{
			"botSid":  pa.BotSid,
			"groupId": rawGroupID,
		}, &resp); err != nil {
			return
		}
		if resp.GroupName != "" && d.Parent != nil {
			d.Parent.GroupNameCache.Store(groupID, &GroupNameCacheItem{Name: resp.GroupName})
			if grp, ok := pa.EndPoint.Session.ServiceAtNew.Load(groupID); ok && grp != nil {
				grp.GroupName = resp.GroupName
				grp.MarkDirty(d)
			}
		}
	}()
}

func (pa *PlatformAdapterLLBot) EditMessage(ctx *MsgContext, msgID, text string) {
	if pa.client == nil {
		return
	}
	channelID := ""
	if ctx != nil && ctx.Group != nil {
		channelID = llbotExtractRawID(ctx.Group.GroupID)
	}
	_ = pa.client.Call("action.editMessage", map[string]any{
		"botSid":    pa.BotSid,
		"channelId": channelID,
		"messageId": msgID,
		"text":      text,
	}, nil)
}

func (pa *PlatformAdapterLLBot) RecallMessage(ctx *MsgContext, msgID string) {
	if pa.client == nil {
		return
	}
	channelID := ""
	if ctx != nil && ctx.Group != nil {
		channelID = llbotExtractRawID(ctx.Group.GroupID)
	}
	_ = pa.client.Call("action.recallMessage", map[string]any{
		"botSid":    pa.BotSid,
		"channelId": channelID,
		"messageId": msgID,
	}, nil)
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
	if a.notifyCh != nil {
		select {
		case a.notifyCh <- struct{}{}:
		default:
		}
	}
}

func (a *llbotCaptureAdapter) Serve() int                          { return 0 }
func (a *llbotCaptureAdapter) DoRelogin() bool                     { return false }
func (a *llbotCaptureAdapter) SetEnable(_ bool)                    {}
func (a *llbotCaptureAdapter) QuitGroup(_ *MsgContext, _ string)   {}
func (a *llbotCaptureAdapter) SetGroupCardName(_ *MsgContext, _ string) {}
func (a *llbotCaptureAdapter) MemberBan(_ string, _ string, _ int64) {}
func (a *llbotCaptureAdapter) MemberKick(_ string, _ string)       {}
func (a *llbotCaptureAdapter) GetGroupInfoAsync(_ string)          {}
func (a *llbotCaptureAdapter) EditMessage(_ *MsgContext, _, _ string) {}
func (a *llbotCaptureAdapter) RecallMessage(_ *MsgContext, _ string)  {}
func (a *llbotCaptureAdapter) SendFileToPerson(_ *MsgContext, _, _, _ string) {}
func (a *llbotCaptureAdapter) SendFileToGroup(_ *MsgContext, _, _, _ string)  {}

func (a *llbotCaptureAdapter) SendToPerson(_ *MsgContext, _, text, _ string) {
	a.appendReply(text)
}

func (a *llbotCaptureAdapter) SendToGroup(_ *MsgContext, _, text, _ string) {
	a.appendReply(text)
}

func (a *llbotCaptureAdapter) SendSegmentToGroup(_ *MsgContext, _ string, msg []message.IMessageElement, _ string) {
	var b string
	for _, el := range msg {
		if t, ok := el.(*message.TextElement); ok {
			b += t.Content
		} else {
			b += fmt.Sprintf("[%v]", el.Type())
		}
	}
	a.appendReply(b)
}

func (a *llbotCaptureAdapter) SendSegmentToPerson(ctx *MsgContext, userID string, msg []message.IMessageElement, flag string) {
	a.SendSegmentToGroup(ctx, userID, msg, flag)
}
