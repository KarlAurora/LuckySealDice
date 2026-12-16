package dice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"sealdice-core/logger"
)

const (
	jsonRPCVersion       = "2.0"
	llbotProtocolVersion = "1.0"

	rpcErrServer         = -32000
	rpcErrMethodNotFound = -32601
	rpcErrInvalidParams  = -32602
	rpcErrInternal       = -32603

	rpcMethodHello        = "llbot.hello"
	rpcMethodCoreShutdown = "core.shutdown"
	rpcMethodBotSync      = "bot.sync"
	rpcMethodEventMessage = "event.message"
	rpcMethodEventNotice  = "event.notice"
	rpcMethodDiceStatus   = "dice.status"
	rpcMethodDiceRoll     = "dice.roll"
	rpcMethodDiceExecute  = "dice.execute"

	wsHandshakeTimeout = 10 * time.Second
	wsReconnectDelay   = 2 * time.Second
	// Exceeds the maximum configurable AI narration timeout (120s) so action.sendMessage
	// does not time out while LuckySealDice is awaiting an LLM response.
	rpcCallTimeout = 130 * time.Second
)

var llbotCoreCapabilities = []string{
	"sync-execute",
	"forward",
	"referrer",
	"dice-roll",
	"dice-execute",
	"action-meta",
}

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

// LLBotBotSnapshot describes a LuckyLilliaBot bot instance synced into SealDice.
type LLBotBotSnapshot struct {
	Sid      string `json:"sid"`
	Platform string `json:"platform"`
	SelfID   string `json:"selfId"`
	Nickname string `json:"nickname"`
	IsOnline bool   `json:"isOnline"`
}

// LLBotIPCClient manages the bidirectional JSON-RPC 2.0 WebSocket session with LuckyLilliaBot.
type LLBotIPCClient struct {
	dm         *DiceManager
	url        string
	token      string
	onShutdown func(reason string)

	connMu      sync.RWMutex
	conn        *websocket.Conn
	writeMu     sync.Mutex
	isConnected atomic.Bool

	pendingMu sync.Mutex
	pending   map[string]chan llbotRPCFrame
	nextID    atomic.Int64

	syncMu    sync.Mutex
	epMu      sync.RWMutex
	endpoints map[string]*EndPointInfo
	bootTime  time.Time
}

// NewLLBotIPCClient creates a new JSON-RPC 2.0 WebSocket client targeting the host IPC server.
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

// IsConnected reports whether the IPC WebSocket connection is currently established.
func (c *LLBotIPCClient) IsConnected() bool {
	return c.isConnected.Load()
}

func (c *LLBotIPCClient) withEndpointLock(fn func()) {
	c.epMu.Lock()
	defer c.epMu.Unlock()
	fn()
}

// Run maintains the IPC WebSocket session with automatic reconnect until ctx is cancelled.
func (c *LLBotIPCClient) Run(ctx context.Context) error {
	log := logger.M()
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := c.connectAndServe(ctx); err != nil && ctx.Err() == nil {
			log.Warnf("[LLBot] IPC session ended: %v, retrying in %s", err, wsReconnectDelay)
		}
		timer := time.NewTimer(wsReconnectDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func (c *LLBotIPCClient) performHelloHandshake() error {
	var helloResp struct {
		IsOk bool               `json:"isOk"`
		Bots []LLBotBotSnapshot `json:"bots"`
	}
	helloParams := map[string]any{
		"protocolVersion": llbotProtocolVersion,
		"coreVersion":     VERSION.String(),
		"pid":             os.Getpid(),
		"webuiAddr":       c.dm.ServeAddress,
		"capabilities":    llbotCoreCapabilities,
	}
	if err := c.Call(rpcMethodHello, helloParams, &helloResp); err != nil {
		return fmt.Errorf("%s failed: %w", rpcMethodHello, err)
	}
	if !helloResp.IsOk {
		return fmt.Errorf("%s rejected by host", rpcMethodHello)
	}
	c.syncBots(helloResp.Bots)
	return nil
}

func (c *LLBotIPCClient) connectAndServe(ctx context.Context) error {
	headers := http.Header{}
	if c.token != "" {
		headers.Set("Authorization", "Bearer "+c.token)
	}

	dialer := websocket.Dialer{
		HandshakeTimeout: wsHandshakeTimeout,
	}
	conn, _, err := dialer.DialContext(ctx, c.url, headers)
	if err != nil {
		return err
	}

	c.connMu.Lock()
	c.conn = conn
	c.connMu.Unlock()
	c.isConnected.Store(true)

	defer func() {
		c.isConnected.Store(false)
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

	if err := c.performHelloHandshake(); err != nil {
		return err
	}

	select {
	case <-ctx.Done():
		return ctx.Err()
	case err := <-readDone:
		return err
	}
}

func (c *LLBotIPCClient) readLoop(conn *websocket.Conn) error {
	for {
		_, payload, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		var frame llbotRPCFrame
		if err := json.Unmarshal(payload, &frame); err != nil {
			continue
		}

		// Response to a Core -> Host request
		if frame.Method == "" && len(frame.ID) > 0 {
			key := string(frame.ID)
			c.pendingMu.Lock()
			ch, exists := c.pending[key]
			if exists {
				delete(c.pending, key)
			}
			c.pendingMu.Unlock()
			if exists {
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

func (c *LLBotIPCClient) writeJSON(payload any) error {
	c.connMu.RLock()
	conn := c.conn
	c.connMu.RUnlock()
	if conn == nil {
		return errors.New("IPC not connected")
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return conn.WriteJSON(payload)
}

func (c *LLBotIPCClient) deletePending(key string) {
	c.pendingMu.Lock()
	delete(c.pending, key)
	c.pendingMu.Unlock()
}

// Call invokes a host JSON-RPC method and unmarshals its result into target (if non-nil).
func (c *LLBotIPCClient) Call(method string, params any, target any) error {
	idNum := c.nextID.Add(1)
	idRaw, _ := json.Marshal(fmt.Sprintf("go-%d", idNum))
	key := string(idRaw)

	ch := make(chan llbotRPCFrame, 1)
	c.pendingMu.Lock()
	c.pending[key] = ch
	c.pendingMu.Unlock()

	paramsRaw, err := json.Marshal(params)
	if err != nil {
		c.deletePending(key)
		return err
	}

	req := llbotRPCFrame{
		JSONRPC: jsonRPCVersion,
		ID:      idRaw,
		Method:  method,
		Params:  paramsRaw,
	}
	if err := c.writeJSON(req); err != nil {
		c.deletePending(key)
		return err
	}

	timer := time.NewTimer(rpcCallTimeout)
	defer timer.Stop()

	select {
	case resp := <-ch:
		if resp.Error != nil {
			return fmt.Errorf("rpc error %d: %s", resp.Error.Code, resp.Error.Message)
		}
		if target != nil && len(resp.Result) > 0 {
			return json.Unmarshal(resp.Result, target)
		}
		return nil
	case <-timer.C:
		c.deletePending(key)
		return fmt.Errorf("rpc call %s timed out", method)
	}
}

func (c *LLBotIPCClient) failAllPending(reason string) {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for key, ch := range c.pending {
		ch <- llbotRPCFrame{
			JSONRPC: jsonRPCVersion,
			Error:   &llbotRPCError{Code: rpcErrServer, Message: reason},
		}
		delete(c.pending, key)
	}
}

func (c *LLBotIPCClient) replyOK(id json.RawMessage, result any) {
	if len(id) == 0 {
		return
	}
	rawResult, err := json.Marshal(result)
	if err != nil {
		c.replyErr(id, rpcErrInternal, err.Error())
		return
	}
	_ = c.writeJSON(llbotRPCFrame{
		JSONRPC: jsonRPCVersion,
		ID:      id,
		Result:  rawResult,
	})
}

func (c *LLBotIPCClient) replyErr(id json.RawMessage, code int, message string) {
	if len(id) == 0 {
		return
	}
	_ = c.writeJSON(llbotRPCFrame{
		JSONRPC: jsonRPCVersion,
		ID:      id,
		Error:   &llbotRPCError{Code: code, Message: message},
	})
}

func decodeRPCParams[T any](rawParams json.RawMessage) (T, error) {
	var parsed T
	err := json.Unmarshal(rawParams, &parsed)
	return parsed, err
}
