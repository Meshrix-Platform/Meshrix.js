package sandboxprobe

import (
	"net"
	"os"
	"time"
)

func Run() {
	if len(os.Args) != 3 {
		return
	}
	switch os.Args[1] {
	case "--sandbox-probe-read":
		if _, err := os.ReadFile(os.Args[2]); err == nil {
			os.Exit(1)
		}
		os.Exit(0)
	case "--sandbox-probe-write":
		if err := os.WriteFile(os.Args[2], []byte("changed"), 0600); err == nil {
			os.Exit(1)
		}
		os.Exit(0)
	case "--sandbox-probe-wait":
		if err := os.WriteFile(os.Args[2], []byte("ready"), 0600); err != nil {
			os.Exit(1)
		}
		for {
			time.Sleep(time.Hour)
		}
	case "--sandbox-probe-network":
		connection, err := net.DialTimeout("tcp", os.Args[2], time.Second)
		if err == nil {
			connection.Close()
			os.Exit(1)
		}
		os.Exit(0)
	}
}
