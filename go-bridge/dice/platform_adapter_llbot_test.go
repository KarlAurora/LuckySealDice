package dice

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"sync"
	"testing"

	"gopkg.in/yaml.v3"

	"sealdice-core/message"
)

func TestServeQQSkipsLLBotAdapterWithoutPanic(t *testing.T) {
	ep := &EndPointInfo{
		EndPointInfoBase: EndPointInfoBase{
			ID:           "ep-llbot-qq",
			Platform:     "QQ",
			ProtocolType: "llbot",
			Enable:       true,
		},
		Adapter: &PlatformAdapterLLBot{
			BotSid:   "ntqq:10001",
			Platform: "ntqq",
			SelfID:   "10001",
		},
	}

	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("ServeQQ panicked for llbot endpoint: %v", r)
		}
	}()

	ServeQQ(&Dice{}, ep)
}

func TestLLBotEndpointUnmarshalYAMLAndBindRuntimeAllPlatforms(t *testing.T) {
	platforms := []struct {
		name     string
		platform string
		botSid   string
		selfID   string
	}{
		{name: "QQ", platform: "QQ", botSid: "ntqq:20260001", selfID: "20260001"},
		{name: "DISCORD", platform: "DISCORD", botSid: "discord:998877", selfID: "998877"},
		{name: "TG", platform: "TG", botSid: "telegram:554433", selfID: "554433"},
	}

	session := &IMSession{}
	for _, tc := range platforms {
		t.Run(tc.name, func(t *testing.T) {
			orig := &EndPointInfo{
				EndPointInfoBase: EndPointInfoBase{
					ID:           "id-" + tc.name,
					Platform:     tc.platform,
					ProtocolType: "llbot",
					UserID:       tc.platform + ":" + tc.selfID,
					Enable:       true,
				},
				Adapter: &PlatformAdapterLLBot{
					BotSid:   tc.botSid,
					Platform: tc.platform,
					SelfID:   tc.selfID,
				},
			}

			raw, err := yaml.Marshal(orig)
			if err != nil {
				t.Fatalf("yaml.Marshal failed: %v", err)
			}

			var decoded EndPointInfo
			if err := yaml.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("yaml.Unmarshal failed: %v", err)
			}

			pa, ok := decoded.Adapter.(*PlatformAdapterLLBot)
			if !ok || pa == nil {
				t.Fatalf("expected *PlatformAdapterLLBot, got %T", decoded.Adapter)
			}
			if pa.BotSid != tc.botSid {
				t.Fatalf("expected BotSid=%q, got %q", tc.botSid, pa.BotSid)
			}

			decoded.BindRuntime(session)
			if pa.EndPoint != &decoded {
				t.Fatalf("expected BindRuntime to bind pa.EndPoint")
			}
			if decoded.Session != session {
				t.Fatalf("expected BindRuntime to bind ep.Session")
			}
		})
	}
}

func TestLLBotSyncBotsReclaimsAndDeduplicatesPersistedEndpoints(t *testing.T) {
	session := &IMSession{}
	d := &Dice{ImSession: session}
	dm := &DiceManager{Dice: d}

	persistedA := &EndPointInfo{
		EndPointInfoBase: EndPointInfoBase{
			ID:           "persisted-1",
			Nickname:     "OldNick",
			UserID:       "QQ:20260001",
			Platform:     "QQ",
			ProtocolType: "llbot",
			Enable:       true,
			Session:      session,
		},
		Adapter: &PlatformAdapterLLBot{
			BotSid:   "ntqq:20260001",
			Platform: "ntqq",
			SelfID:   "20260001",
		},
	}
	duplicateA := &EndPointInfo{
		EndPointInfoBase: EndPointInfoBase{
			ID:           "persisted-dup",
			Nickname:     "DupNick",
			UserID:       "QQ:20260001",
			Platform:     "QQ",
			ProtocolType: "llbot",
			Enable:       true,
			Session:      session,
		},
		Adapter: &PlatformAdapterLLBot{
			BotSid:   "ntqq:20260001",
			Platform: "ntqq",
			SelfID:   "20260001",
		},
	}
	otherEndpoint := &EndPointInfo{
		EndPointInfoBase: EndPointInfoBase{
			ID:           "non-llbot",
			Platform:     "UI",
			ProtocolType: "",
			Enable:       true,
		},
		Adapter: &PlatformAdapterHTTP{},
	}
	session.EndPoints = []*EndPointInfo{persistedA, duplicateA, otherEndpoint}

	client := NewLLBotIPCClient(dm, "ws://127.0.0.1:0/rpc", "tok", nil)
	client.syncBots([]LLBotBotSnapshot{
		{
			Sid:      "ntqq:20260001",
			Platform: "ntqq",
			SelfID:   "20260001",
			Nickname: "NewNick",
			IsOnline: true,
		},
	})

	if len(session.EndPoints) != 2 {
		t.Fatalf("expected 2 endpoints after deduplication (1 llbot + 1 non-llbot), got %d", len(session.EndPoints))
	}
	if session.EndPoints[0].ID != "persisted-1" {
		t.Fatalf("expected persisted endpoint ID to be preserved, got %q", session.EndPoints[0].ID)
	}
	if session.EndPoints[0].Nickname != "NewNick" {
		t.Fatalf("expected nickname updated to NewNick, got %q", session.EndPoints[0].Nickname)
	}
	pa := session.EndPoints[0].Adapter.(*PlatformAdapterLLBot)
	if pa.client != client || pa.EndPoint != session.EndPoints[0] {
		t.Fatalf("expected adapter client and endpoint to be rebound")
	}
}

func TestBuildLLBotActionMetaSanitizesHiddenRollGroupNotice(t *testing.T) {
	ctx := &MsgContext{
		CommandHideFlag: "QQ-Group:12345",
		Player:          &GroupPlayerInfo{Name: "调查员A"},
		Group:           &GroupInfo{GroupName: "克苏鲁跑团群", System: "coc7"},
		CommandInfo: map[string]any{
			"cmd":    "roll",
			"pcName": "调查员A",
			"hide":   true,
			"items": []any{
				map[string]any{"expr": "1d100", "value": 7},
			},
		},
	}

	groupMeta := buildLLBotActionMeta(ctx, "group")
	if groupMeta == nil {
		t.Fatalf("expected non-nil group meta")
	}
	groupInfo, ok := groupMeta["commandInfo"].(map[string]any)
	if !ok {
		t.Fatalf("expected commandInfo map in group meta")
	}
	if _, leaked := groupInfo["items"]; leaked {
		t.Fatalf("expected hidden roll items to be stripped from group notice meta")
	}
	if groupInfo["isHidden"] != true {
		t.Fatalf("expected commandInfo.isHidden=true, got %#v", groupInfo["isHidden"])
	}
	if _, hasLegacy := groupInfo["hide"]; hasLegacy {
		t.Fatalf("expected legacy hide key to be normalized to isHidden")
	}
	if groupMeta["ruleSystem"] != "coc7" || groupMeta["playerName"] != "调查员A" {
		t.Fatalf("unexpected group meta fields: %#v", groupMeta)
	}

	privateMeta := buildLLBotActionMeta(ctx, "private")
	privateInfo, ok := privateMeta["commandInfo"].(map[string]any)
	if !ok {
		t.Fatalf("expected commandInfo map in private meta")
	}
	if _, exists := privateInfo["items"]; !exists {
		t.Fatalf("expected hidden roll items to be preserved for private recipient")
	}
	if privateInfo["isHidden"] != true {
		t.Fatalf("expected private commandInfo.isHidden=true, got %#v", privateInfo["isHidden"])
	}
}

func TestLLBotPlatformToSealHandlesWhitespaceAndAliases(t *testing.T) {
	cases := map[string]string{
		"":            "QQ",
		"   ":         "QQ",
		"ntqq":        "QQ",
		"  OneBot  ":  "QQ",
		"telegram":    "TG",
		"discord":     "DISCORD",
		"  custom  ":  "CUSTOM",
	}
	for input, expected := range cases {
		if got := llbotPlatformToSeal(input); got != expected {
			t.Fatalf("llbotPlatformToSeal(%q) = %q, want %q", input, got, expected)
		}
	}
}

func TestLLBotElementRoundTripAndBoundedImageStream(t *testing.T) {
	wireIn := []LLBotWireElement{
		{Type: "text", Text: "hello "},
		{Type: "at", ID: "12345"},
		{Type: "at", ID: "all", IsAll: true},
		{Type: "quote", ID: "msg-1", SenderID: "99"},
		{Type: "face", ID: "14"},
		{Type: "poke", Target: "88"},
		{Type: "tts", Text: "speak"},
	}

	sealElems := llbotWireToSealElements(wireIn)
	if len(sealElems) != len(wireIn) {
		t.Fatalf("expected %d seal elements, got %d", len(wireIn), len(sealElems))
	}

	wireOut := sealElementsToLLBotWire(sealElems)
	if len(wireOut) != len(wireIn) {
		t.Fatalf("expected %d round-tripped wire elements, got %d", len(wireIn), len(wireOut))
	}
	if wireOut[2].Type != "at" || !wireOut[2].IsAll {
		t.Fatalf("expected @all preserved, got %#v", wireOut[2])
	}

	// Verify inline image stream encodes to base64
	payload := []byte("fake-png-bytes")
	imgWire := sealElementsToLLBotWire([]message.IMessageElement{
		&message.ImageElement{
			File: &message.FileElement{
				ContentType: "image/png",
				Stream:      bytes.NewReader(payload),
			},
		},
	})
	if len(imgWire) != 1 || imgWire[0].Base64 != base64.StdEncoding.EncodeToString(payload) {
		t.Fatalf("unexpected inline image wire element: %#v", imgWire)
	}
}

func TestLLBotInboundPreservesSyncedNickname(t *testing.T) {
	session := &IMSession{}
	d := &Dice{ImSession: session}
	dm := &DiceManager{Dice: d}
	client := NewLLBotIPCClient(dm, "ws://127.0.0.1:0/rpc", "tok", nil)

	client.syncBots([]LLBotBotSnapshot{
		{
			Sid:      "ntqq:55501",
			Platform: "ntqq",
			SelfID:   "55501",
			Nickname: "海豹真名",
			IsOnline: true,
		},
	})

	// Simulate an inbound message with empty nickname (as handleInboundMessage does)
	ep := client.ensureEndpointForDice(d, LLBotBotSnapshot{
		Sid:      "ntqq:55501",
		Platform: "ntqq",
		SelfID:   "55501",
		Nickname: "",
		IsOnline: true,
	}, true)

	if ep.Nickname != "海豹真名" {
		t.Fatalf("expected synced nickname to be preserved, got %q", ep.Nickname)
	}
}

func TestLLBotAdapterReferrerCacheEvictionAndConcurrentScopes(t *testing.T) {
	pa := &PlatformAdapterLLBot{BotSid: "ntqq:777"}

	// Fill past maxReferrersPerAdapter and verify bounded size
	for i := 0; i < maxReferrersPerAdapter+50; i++ {
		scope := pa.beginExec(fmt.Sprintf("group:%d", i), fmt.Sprintf("ref-%d", i))
		pa.endExec(scope)
	}
	pa.scopeMu.RLock()
	size := len(pa.refByTarget)
	_, oldestPresent := pa.refByTarget["group:0"]
	pa.scopeMu.RUnlock()
	if size != maxReferrersPerAdapter {
		t.Fatalf("expected refByTarget capped at %d, got %d", maxReferrersPerAdapter, size)
	}
	if oldestPresent {
		t.Fatalf("expected oldest referrer key to be evicted")
	}

	// Verify concurrent execMu serialization + SetEnable safety under -race
	session := &IMSession{}
	d := &Dice{ImSession: session}
	dm := &DiceManager{Dice: d}
	client := NewLLBotIPCClient(dm, "ws://127.0.0.1:0/rpc", "tok", nil)
	ep := client.ensureEndpointForDice(d, LLBotBotSnapshot{
		Sid:      "ntqq:777",
		Platform: "ntqq",
		SelfID:   "777",
		Nickname: "Bot777",
		IsOnline: true,
	}, true)
	adapter := ep.Adapter.(*PlatformAdapterLLBot)

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		idx := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			adapter.execMu.Lock()
			scope := adapter.beginExec(fmt.Sprintf("group:%d", idx), fmt.Sprintf("ref-%d", idx))
			ref := adapter.recordReplyAndReferrer(fmt.Sprintf("group:%d", idx))
			if ref != fmt.Sprintf("ref-%d", idx) {
				t.Errorf("scope cross-talk: got %q, want ref-%d", ref, idx)
			}
			count := adapter.endExec(scope)
			if count != 1 {
				t.Errorf("expected replyCount=1, got %d", count)
			}
			adapter.execMu.Unlock()
		}()
	}

	for i := 0; i < 8; i++ {
		enable := i%2 == 0
		wg.Add(1)
		go func() {
			defer wg.Done()
			adapter.SetEnable(enable)
			_ = client.buildStatus()
		}()
	}
	wg.Wait()
}

func TestExtractLLBotChannelIDAndUnboundClientError(t *testing.T) {
	groupCtx := &MsgContext{
		Group:  &GroupInfo{GroupID: "QQ-Group:998877"},
		Player: &GroupPlayerInfo{UserID: "QQ:12345"},
	}
	if got := extractLLBotChannelID(groupCtx); got != "998877" {
		t.Fatalf("expected group channel 998877, got %q", got)
	}

	privateFlagCtx := &MsgContext{
		IsPrivate: true,
		Group:     &GroupInfo{GroupID: "PG-QQ:12345"},
		Player:    &GroupPlayerInfo{UserID: "QQ:12345"},
	}
	if got := extractLLBotChannelID(privateFlagCtx); got != "private:12345" {
		t.Fatalf("expected private channel private:12345, got %q", got)
	}

	unboundAdapter := &PlatformAdapterLLBot{BotSid: "ntqq:unbound"}
	if err := unboundAdapter.callAction(rpcActionRecallMsg, map[string]any{}, nil); err != errIPCClientUnbound {
		t.Fatalf("expected errIPCClientUnbound, got %v", err)
	}
}
