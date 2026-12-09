package main

import (
	"context"
	"io"
	"os"
	"os/signal"
	"syscall"

	"sealdice-core/dice"
	"sealdice-core/logger"
	"sealdice-core/utils/dboperator"
)

// runLLBotEmbedded replaces trayInit when sealdice-core is launched as a managed
// LuckyLilliaBot sidecar via --llbot-ipc or LLBOT_EMBEDDED=1.
func runLLBotEmbedded(dm *dice.DiceManager, ipcURL string, _ string, cleanUp func()) {
	log := logger.M()
	token := os.Getenv("LLBOT_IPC_TOKEN")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	shutdown := func(reason string) {
		log.Infof("[LLBot] Embedded shutdown requested (%s)", reason)
		cancel()
	}

	// Watch OS signals
	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGINT, syscall.SIGTERM)
		select {
		case sig := <-sigCh:
			shutdown("signal:" + sig.String())
		case <-ctx.Done():
		}
	}()

	// Watch parent process stdin pipe EOF so sidecar exits cleanly if host dies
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
