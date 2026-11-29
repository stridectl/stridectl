import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import { Spinner, TextInput } from "@inkjs/ui";
import { createOpencodeClient } from "@opencode-ai/sdk";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
}

export interface PendingPermission {
  id: string;
  type: string;
  title: string;
  pattern?: string | string[];
  sessionID: string;
}

export type PermissionDecision = "once" | "always" | "reject";

export function SessionView({
  baseUrl,
  password,
  profile = "default",
}: {
  baseUrl: string;
  password?: string;
  profile?: string;
}) {
  const { exit } = useApp();
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [streamingText, setStreamingText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [pendingPermissions, setPendingPermissions] = useState<PendingPermission[]>([]);
  const [submittingPermission, setSubmittingPermission] = useState(false);

  const activePermission = pendingPermissions[0] ?? null;

  const clientRef = useRef(
    createOpencodeClient({
      baseUrl,
      ...(password
        ? {
            headers: {
              Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
            },
          }
        : {}),
    })
  );

  const respondToPermission = async (
    perm: PendingPermission,
    response: PermissionDecision
  ) => {
    if (!sessionId || submittingPermission) return;
    setSubmittingPermission(true);
    setError(null);
    try {
      await clientRef.current.postSessionIdPermissionsPermissionId({
        path: { id: sessionId, permissionID: perm.id },
        body: { response },
      });
      setPendingPermissions((prev) => prev.filter((p) => p.id !== perm.id));
      setMessages((prev) => [
        ...prev,
        {
          id: `${Date.now()}-perm`,
          role: "system",
          text: `Permission "${perm.title}" (${perm.type}): ${response}`,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingPermission(false);
    }
  };

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      exit();
      return;
    }

    if (activePermission && !submittingPermission) {
      const lower = input.toLowerCase();
      if (lower === "y" || input === "1") {
        void respondToPermission(activePermission, "once");
      } else if (lower === "a" || input === "2") {
        void respondToPermission(activePermission, "always");
      } else if (lower === "n" || input === "3" || key.escape) {
        void respondToPermission(activePermission, "reject");
      }
    }
  });

  useEffect(() => {
    let cancelled = false;
    const abortController = new AbortController();

    async function initSession() {
      try {
        const client = clientRef.current;
        const created = await client.session.create({
          body: { title: `stridectl (${profile})` },
        });
        const sid = created.data?.id;
        if (!sid) {
          throw new Error("Server did not return a session ID.");
        }
        if (cancelled) return;
        setSessionId(sid);

        // Subscribe to SSE event stream for live assistant deltas and permission prompts
        const events = await client.event.subscribe({
          signal: abortController.signal,
        });

        for await (const event of events.stream) {
          if (cancelled) break;
          const ev = event as {
            type?: string;
            properties?: {
              id?: string;
              type?: string;
              title?: string;
              pattern?: string | string[];
              sessionID?: string;
              permissionID?: string;
              part?: { type?: string; text?: string; sessionID?: string };
              delta?: string;
            };
          };

          if (ev.type === "message.part.updated") {
            const part = ev.properties?.part;
            if (part?.sessionID === sid && part.type === "text" && typeof part.text === "string") {
              setStreamingText(part.text);
            }
          } else if (ev.type === "permission.updated") {
            const props = ev.properties;
            if (props?.sessionID === sid && props.id && props.title) {
              const perm: PendingPermission = {
                id: props.id,
                type: props.type ?? "tool",
                title: props.title,
                pattern: props.pattern,
                sessionID: props.sessionID,
              };
              setPendingPermissions((prev) =>
                prev.some((p) => p.id === perm.id) ? prev : [...prev, perm]
              );
            }
          } else if (ev.type === "permission.replied") {
            const props = ev.properties;
            if (props?.sessionID === sid && props.permissionID) {
              setPendingPermissions((prev) =>
                prev.filter((p) => p.id !== props.permissionID)
              );
            }
          } else if (ev.type === "session.idle" && ev.properties?.sessionID === sid) {
            setStreamingText((current) => {
              if (current.trim()) {
                setMessages((prev) => [
                  ...prev,
                  { id: `${Date.now()}-assistant`, role: "assistant", text: current },
                ]);
              }
              return "";
            });
            setBusy(false);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setBusy(false);
        }
      }
    }

    initSession();
    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [baseUrl, profile]);

  const handlePromptSubmit = async (rawPrompt: string) => {
    const prompt = rawPrompt.trim();
    if (!prompt || !sessionId || busy || activePermission) return;

    if (prompt === "/exit" || prompt === "/quit") {
      exit();
      return;
    }

    setInputKey((k) => k + 1);
    setMessages((prev) => [
      ...prev,
      { id: `${Date.now()}-user`, role: "user", text: prompt },
    ]);
    setBusy(true);
    setError(null);

    try {
      await clientRef.current.session.prompt({
        path: { id: sessionId },
        body: {
          parts: [{ type: "text", text: prompt }],
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Box flexDirection="column" padding={1} borderStyle="round" borderColor="cyan">
      <Box justifyContent="space-between">
        <Text bold color="cyan">@stridectl/cli — Interactive Session</Text>
        <Text dimColor>profile: {profile} | {baseUrl}</Text>
      </Box>

      <Box flexDirection="column" marginTop={1} marginBottom={1}>
        {messages.slice(-10).map((msg) => (
          <Box key={msg.id} flexDirection="column" marginBottom={1}>
            <Text
              bold
              color={
                msg.role === "user" ? "green" : msg.role === "system" ? "yellow" : "blue"
              }
            >
              {msg.role === "user" ? "You:" : msg.role === "system" ? "System:" : "Assistant:"}
            </Text>
            <Text>{msg.text}</Text>
          </Box>
        ))}

        {streamingText && (
          <Box flexDirection="column" marginBottom={1}>
            <Text bold color="blue">Assistant:</Text>
            <Text>{streamingText}</Text>
          </Box>
        )}

        {error && <Text color="red">Error: {error}</Text>}
      </Box>

      {activePermission ? (
        <Box flexDirection="column" paddingX={1} borderStyle="single" borderColor="yellow">
          <Text bold color="yellow">
            Tool Approval Required ({activePermission.type})
          </Text>
          <Text>{activePermission.title}</Text>
          {activePermission.pattern && (
            <Text dimColor>
              Pattern:{" "}
              {Array.isArray(activePermission.pattern)
                ? activePermission.pattern.join(", ")
                : activePermission.pattern}
            </Text>
          )}
          <Text color="yellow">
            [y/1] Allow once   [a/2] Always allow   [n/3/Esc] Deny
          </Text>
        </Box>
      ) : !sessionId && !error ? (
        <Spinner label="Connecting to OpenCode session..." />
      ) : busy ? (
        <Spinner label="Agent thinking..." />
      ) : (
        <Box>
          <Text bold color="green">&gt; </Text>
          <TextInput
            key={inputKey}
            placeholder="Send a prompt (/exit to quit)..."
            onSubmit={handlePromptSubmit}
          />
        </Box>
      )}
    </Box>
  );
}
