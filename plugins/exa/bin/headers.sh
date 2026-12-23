#!/bin/sh
# Prints the auth header for the hosted Exa MCP server. Claude Code runs it on each connect.
# The key comes from Infisical through mit-schluessel (188_security) and is never written to a file.
# WHY A PLUGIN CALLED exa: the tools keep the name mcp__plugin_exa_exa__*, which orch grants to the
# researcher and denies to the rest (internal/permit/exa.go). It replaces exa@synced, whose OAuth sign-in expired.
PATH="$HOME/.local/bin:$PATH"
exec mit-schluessel EXA_API_KEY -- jq -n '{"x-api-key": env.EXA_API_KEY}'
