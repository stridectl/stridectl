import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { PolicyEngine } from "../src/runtime/policy.ts";

describe("PolicyEngine", () => {
  let engine;

  beforeEach(() => {
    engine = new PolicyEngine();
  });

  afterEach(() => {
    engine.clear();
  });

  it("unknown tool returns 'prompt' by default", () => {
    const decision = engine.evaluate("agent-1", "unknown-tool");
    assert.equal(decision, "prompt");
  });

  it("deny at project level overrides allow at default", () => {
    engine.addRule({ tool: "shell", decision: "allow", scope: "default" });
    engine.addRule({ tool: "shell", decision: "deny", scope: "project", scopeValue: "my-project" });

    const decision = engine.evaluate("agent-1", "shell", { project: "my-project" });
    assert.equal(decision, "deny");
  });

  it("allow at default applies when no project override", () => {
    engine.addRule({ tool: "shell", decision: "allow", scope: "default" });
    engine.addRule({ tool: "shell", decision: "deny", scope: "project", scopeValue: "other-project" });

    const decision = engine.evaluate("agent-1", "shell", { project: "my-project" });
    assert.equal(decision, "allow");
  });

  it("agentType scope overrides project scope", () => {
    engine.addRule({ tool: "write", decision: "deny", scope: "project", scopeValue: "my-project" });
    engine.addRule({ tool: "write", decision: "allow", scope: "agentType", scopeValue: "coder" });

    const decision = engine.evaluate("agent-1", "write", { project: "my-project", agentType: "coder" });
    assert.equal(decision, "allow");
  });

  it("agentId scope wins over agentType, project, and default", () => {
    engine.addRule({ tool: "read", decision: "allow", scope: "default" });
    engine.addRule({ tool: "read", decision: "deny", scope: "project", scopeValue: "my-project" });
    engine.addRule({ tool: "read", decision: "allow", scope: "agentType", scopeValue: "coder" });
    engine.addRule({ tool: "read", decision: "deny", scope: "agentId", scopeValue: "agent-42" });

    const decision = engine.evaluate("agent-42", "read", { project: "my-project", agentType: "coder" });
    assert.equal(decision, "deny");
  });

  it("agentId allow overrides project deny", () => {
    engine.addRule({ tool: "exec", decision: "deny", scope: "project", scopeValue: "secure-project" });
    engine.addRule({ tool: "exec", decision: "allow", scope: "agentId", scopeValue: "trusted-agent" });

    const decision = engine.evaluate("trusted-agent", "exec", { project: "secure-project" });
    assert.equal(decision, "allow");
  });

  it("wildcard tool '*' acts as fallback for any tool", () => {
    engine.addRule({ tool: "*", decision: "deny", scope: "default" });
    engine.addRule({ tool: "read", decision: "allow", scope: "default" });

    // Explicit rule for 'read' should win over wildcard
    assert.equal(engine.evaluate("agent-1", "read"), "allow");
    // Unknown tool falls back to wildcard
    assert.equal(engine.evaluate("agent-1", "unknown-tool"), "deny");
  });

  it("wildcard at agentId scope overrides explicit tool at project scope", () => {
    engine.addRule({ tool: "write", decision: "allow", scope: "project", scopeValue: "my-project" });
    engine.addRule({ tool: "*", decision: "deny", scope: "agentId", scopeValue: "restricted-agent" });

    const decision = engine.evaluate("restricted-agent", "write", { project: "my-project" });
    assert.equal(decision, "deny");
  });

  it("listRules returns defensive copies", () => {
    engine.addRule({ tool: "shell", decision: "allow", scope: "default" });
    const rules = engine.listRules();
    rules[0].decision = "deny";

    const rulesAgain = engine.listRules();
    assert.equal(rulesAgain[0].decision, "allow");
  });

  it("clear removes all rules", () => {
    engine.addRule({ tool: "shell", decision: "allow", scope: "default" });
    engine.clear();

    assert.equal(engine.listRules().length, 0);
    assert.equal(engine.evaluate("agent-1", "shell"), "prompt");
  });

  it("throws on invalid scopeValue for non-default scope", () => {
    assert.throws(
      () => engine.addRule({ tool: "shell", decision: "allow", scope: "project" }),
      /scopeValue required/
    );
  });

  it("throws on scopeValue for default scope", () => {
    assert.throws(
      () => engine.addRule({ tool: "shell", decision: "allow", scope: "default", scopeValue: "x" }),
      /must not be provided for 'default' scope/
    );
  });

  it("throws on empty tool", () => {
    assert.throws(
      () => engine.addRule({ tool: "", decision: "allow", scope: "default" }),
      /tool must be a non-empty string/
    );
  });

  it("throws on invalid decision", () => {
    assert.throws(
      () => engine.addRule({ tool: "shell", decision: "invalid", scope: "default" }),
      /decision must be/
    );
  });

  it("throws on empty agentId in evaluate", () => {
    assert.throws(
      () => engine.evaluate("", "shell"),
      /agentId must be a non-empty string/
    );
  });

  it("throws on empty tool in evaluate", () => {
    assert.throws(
      () => engine.evaluate("agent-1", ""),
      /tool must be a non-empty string/
    );
  });

  it("multiple rules at same scope: last added wins for same tool", () => {
    engine.addRule({ tool: "shell", decision: "allow", scope: "default" });
    engine.addRule({ tool: "shell", decision: "deny", scope: "default" });

    // Same scope, same tool - later rule has same precedence, so it wins
    const decision = engine.evaluate("agent-1", "shell");
    assert.equal(decision, "deny");
  });

  it("different tools at same scope don't interfere", () => {
    engine.addRule({ tool: "read", decision: "allow", scope: "default" });
    engine.addRule({ tool: "write", decision: "deny", scope: "default" });

    assert.equal(engine.evaluate("agent-1", "read"), "allow");
    assert.equal(engine.evaluate("agent-1", "write"), "deny");
  });

  it("project scope only matches exact project name", () => {
    engine.addRule({ tool: "shell", decision: "deny", scope: "project", scopeValue: "project-a" });

    assert.equal(engine.evaluate("agent-1", "shell", { project: "project-a" }), "deny");
    assert.equal(engine.evaluate("agent-1", "shell", { project: "project-b" }), "prompt");
    assert.equal(engine.evaluate("agent-1", "shell", { project: "project-a" }), "deny");
  });

  it("agentType scope only matches exact agent type", () => {
    engine.addRule({ tool: "shell", decision: "allow", scope: "agentType", scopeValue: "planner" });

    assert.equal(engine.evaluate("agent-1", "shell", { agentType: "planner" }), "allow");
    assert.equal(engine.evaluate("agent-1", "shell", { agentType: "coder" }), "prompt");
  });

  it("agentId scope only matches exact agent ID", () => {
    engine.addRule({ tool: "shell", decision: "allow", scope: "agentId", scopeValue: "agent-special" });

    assert.equal(engine.evaluate("agent-special", "shell"), "allow");
    assert.equal(engine.evaluate("agent-other", "shell"), "prompt");
  });
});