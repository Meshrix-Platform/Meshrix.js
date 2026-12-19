package service

import (
	"bytes"
	"context"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/Meshrix-Platform/Meshrix.js/services/file-parser/format-convert/internal/service/testdata/sandboxprobe"
)

func init() {
	if runtime.GOOS == "linux" {
		// The Linux qualification image contains only the compiled test binary.
		sandboxprobe.Run()
	}
}

func sandboxProbeBinary(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "darwin" {
		// The full service test binary links CoreFoundation via crypto/x509 before Go
		// init runs, which blocks inside Seatbelt before any probe operation executes.
		binary := filepath.Join(t.TempDir(), "sandbox-probe")
		cmd := exec.CommandContext(t.Context(), "go", "build", "-o", binary, "./testdata/sandboxprobe/cmd")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("build sandbox probe: %v\n%s", err, output)
		}
		return binary
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal("test executable unavailable")
	}
	return binary
}

func TestSandboxRuntimeRejectsOtherFilesystemAndNetwork(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("sandbox adapter unavailable")
	}
	binary := sandboxProbeBinary(t)
	protected := filepath.Join(t.TempDir(), "synthetic.txt")
	if err := os.WriteFile(protected, []byte("unchanged"), 0600); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	for _, probe := range []struct{ mode, target string }{
		{"--sandbox-probe-read", protected},
		{"--sandbox-probe-write", protected},
		{"--sandbox-probe-network", listener.Addr().String()},
	} {
		t.Run(probe.mode, func(t *testing.T) {
			work := t.TempDir()
			command, err := sandboxCommand(context.Background(), binary, work, []string{probe.mode, probe.target})
			if err != nil {
				t.Fatal("sandbox setup unavailable")
			}
			command.Dir = work
			command.Env = converterEnvironment(work)
			isolateProcessLifetime(command)
			var diagnostic bytes.Buffer
			command.Stderr = &diagnostic
			err = command.Run()
			stopProcessDescendants(command)
			if err != nil {
				t.Fatalf("sandbox probe failure: runtimeFatal=%t syscall=%t permission=%t aborted=%t", strings.Contains(diagnostic.String(), "fatal"), strings.Contains(diagnostic.String(), "sysctl"), strings.Contains(diagnostic.String(), "permitted"), strings.Contains(err.Error(), "abort"))
			}
		})
	}
	data, err := os.ReadFile(protected)
	if err != nil || string(data) != "unchanged" {
		t.Fatal("sandbox changed another workspace")
	}
}

func TestSandboxAdmittedProcessContinuesUntilUserCancellation(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("sandbox adapter unavailable")
	}
	binary := sandboxProbeBinary(t)
	work := t.TempDir()
	marker := filepath.Join(work, "synthetic-ready")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	command, err := sandboxCommand(ctx, binary, work, []string{"--sandbox-probe-wait", marker})
	if err != nil {
		t.Fatal("sandbox unavailable")
	}
	command.Env = converterEnvironment(work)
	command.Dir = work
	isolateProcessLifetime(command)
	if err := command.Start(); err != nil {
		t.Fatal("sandbox launch failed")
	}
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if _, err := os.Stat(marker); err == nil {
				if _, deadline := ctx.Deadline(); deadline {
					t.Error("active sandbox received an internal duration deadline")
				}
				cancel()
				if err := <-done; err == nil {
					t.Error("user cancellation did not terminate child")
				}
				stopProcessDescendants(command)
				return
			}
		case <-done:
			stopProcessDescendants(command)
			t.Fatal("sandbox ended viable operation before user cancellation")
		}
	}
}
