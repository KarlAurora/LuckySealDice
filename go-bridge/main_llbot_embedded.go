package main

import (
	"context"
	"io"
	"os"
	"os/signal"
	"sync"
	"sync/atomic"
	"syscall"

	"sealdice-core/dice"
	"sealdice-core/logger"
	"sealdice-core/utils/dboperator"
)

const (
	envLLBotIPCToken = "LLBOT_IPC_TOKEN"
	envLLBotEmbedded = "LLBOT_EMBEDDED"
	embeddedEnvTrue  = "1"
)

var llbotEmbeddedFlag atomic.Bool

// configureLLBotEmbeddedMode records whether sealdice-core was launched in embedded
// LuckyLilliaBot sidecar mode so headless guards (e.g. tray tooltips) stay aligned
// even when only --llbot-ipc is supplied without LLBOT_EMBEDDED=1.
func configureLLBotEmbeddedMode(ipcURL string) bool {
	isEmbedded := ipcURL != "" || os.Getenv(envLLBotEmbedded) == embeddedEnvTrue
	llbotEmbeddedFlag.Store(isEmbedded)
	return isEmbedded
}

// isLLBotEmbeddedMode reports whether sealdice-core is running as a managed LLBot sidecar.
func isLLBotEmbeddedMode() bool {
	return llbotEmbeddedFlag.Load() || os.Getenv(envLLBotEmbedded) == embeddedEnvTrue
}

// runLLBotEmbedded replaces trayInit when sealdice-core is launched as a managed
// LuckyLilliaBot sidecar via --llbot-ipc or LLBOT_EMBEDDED=1.
func runLLBotEmbedded(dm *dice.DiceManager, ipcURL string, cleanUp func()) {
	log := logger.M()
	token := os.Getenv(envLLBotIPCToken)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var shutdownOnce sync.Once
	shutdown := func(reason string) {
		shutdownOnce.Do(func() {
			log.Infof("[LLBot] Embedded shutdown requested (%s)", reason)
			cancel()
		})
	}

	// Watch OS signals for graceful host termination.
	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		defer signal.Stop(sigCh)
		select {
		case sig := <-sigCh:
			shutdown("signal:" + sig.String())
		case <-ctx.Done():
		}
	}()

	// Watch parent process stdin pipe EOF: the Node host holds stdin open for the
	// lifetime of the plugin, so EOF reliably signals an abrupt host crash and
	// prevents an orphaned sealdice-core sidecar process.
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		shutdown("parent-stdin-eof")
	}()

	if ipcURL != "" {
		log.Infof("[LLBot] Connecting to LuckyLilliaBot IPC at %s", ipcURL)
		client := dice.NewLLBotIPCClient(dm, ipcURL, token, shutdown)
		_ = client.Run(ctx)
	} else {
		<-ctx.Done()
	}

	cleanUp()
	dboperator.Close()
	log.Info("[LLBot] sealdice-core embedded process exited cleanly")
}
