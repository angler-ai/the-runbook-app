package main

import (
	"slices"
	"testing"
)

func TestCommandEnvPointsTheAWSCLIAtTheSandboxCA(t *testing.T) {
	if !slices.Contains(commandEnv(request{ProxyURL: "http://127.0.0.1:8080"}), "AWS_CA_BUNDLE="+kubeCA) {
		t.Fatal("AWS_CA_BUNDLE is not set")
	}
}
