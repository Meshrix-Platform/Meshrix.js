package main

import (
	"os"

	"github.com/Meshrix-Platform/Meshrix.js/services/file-parser/format-convert/internal/service/testdata/sandboxprobe"
)

func main() {
	sandboxprobe.Run()
	os.Exit(2)
}
