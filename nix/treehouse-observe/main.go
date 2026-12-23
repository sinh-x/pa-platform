package main

import (
	"github.com/kunchenguid/treehouse/v3/internal/pool"
	"os"
)

func main() {
	data, exit := pool.ObserveJSON(os.Args[1:])
	if _, err := os.Stdout.Write(data); err != nil {
		os.Exit(1)
	}
	os.Exit(exit)
}
