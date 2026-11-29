#!/bin/bash
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
🙋 That makes GLM 5.3 Flash the workspace default, so every new chat and every agent without its own model starts on it. One agent keeps its own model: support-replies is pinned to DeepSeek V4.1 Flash. Switch the default to GLM?
EOF
