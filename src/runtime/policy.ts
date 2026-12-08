/**
 * Multi-Agent Headless Architecture — Cross-Agent Permission Policy Engine (MAH-006).
 *
 * Hierarchical policy engine with precedence: agentId > agentType > project > default.
 * Pure, additive module with zero external dependencies.
 */

export type PolicyDecision = "allow" | "deny" | "prompt";

export type PolicyScope = "default" | "project" | "agentType" | "agentId";

export interface PolicyRule {
  /** Tool name (e.g., "shell", "write", "read") or "*" for wildcard fallback. */
  tool: string;
  /** Decision for this tool under the given scope. */
  decision: PolicyDecision;
  /** Scope level: default < project < agentType < agentId. */
  scope: PolicyScope;
  /** Scope value: project name, agent type, or agent ID. Required for non-default scopes. */
  scopeValue?: string;
}

export interface PolicyContext {
  /** Project name for project-scoped policies. */
  project?: string;
  /** Agent type for agent-type-scoped policies. */
  agentType?: string;
}

const SCOPE_PRECEDENCE: Record<PolicyScope, number> = {
  default: 0,
  project: 1,
  agentType: 2,
  agentId: 3,
};

function matchTool(ruleTool: string, queryTool: string): boolean {
  if (ruleTool === "*") return true;
  return ruleTool === queryTool;
}

function toolSpecificity(ruleTool: string): number {
  return ruleTool === "*" ? 0 : 1;
}

function ruleMatchesContext(rule: PolicyRule, agentId: string, context?: PolicyContext): boolean {
  switch (rule.scope) {
    case "default":
      return true;
    case "project":
      return context?.project === rule.scopeValue;
    case "agentType":
      return context?.agentType === rule.scopeValue;
    case "agentId":
      return rule.scopeValue === agentId;
    default:
      return false;
  }
}

/**
 * Hierarchical policy engine for cross-agent permission governance.
 * Precedence (most specific wins): agentId > agentType > project > default.
 * Unknown tools default to 'prompt'.
 */
export class PolicyEngine {
  private readonly rules: (PolicyRule & { _index: number })[] = [];
  private ruleIndex = 0;

  /**
   * Add a policy rule to the engine.
   * Rules are evaluated in precedence order at evaluation time.
   */
  addRule(rule: PolicyRule): void {
    // Validate scopeValue presence for non-default scopes
    if (rule.scope !== "default" && (!rule.scopeValue || rule.scopeValue.trim() === "")) {
      throw new Error(`scopeValue required for scope '${rule.scope}'`);
    }
    if (rule.scope === "default" && rule.scopeValue) {
      throw new Error("scopeValue must not be provided for 'default' scope");
    }
    if (!rule.tool || typeof rule.tool !== "string" || rule.tool.trim() === "") {
      throw new Error("tool must be a non-empty string");
    }
    if (!["allow", "deny", "prompt"].includes(rule.decision)) {
      throw new Error("decision must be 'allow', 'deny', or 'prompt'");
    }

    this.rules.push({ ...rule, _index: this.ruleIndex++ });
  }

  /**
   * Evaluate the permission decision for a given agent and tool.
   * @param agentId - Unique identifier of the agent requesting permission.
   * @param tool - Tool name being requested (e.g., "shell", "write").
   * @param context - Optional context (project, agentType) for scoped policies.
   * @returns PolicyDecision: 'allow', 'deny', or 'prompt'.
   */
  evaluate(agentId: string, tool: string, context?: PolicyContext): PolicyDecision {
    if (!agentId || typeof agentId !== "string" || agentId.trim() === "") {
      throw new Error("agentId must be a non-empty string");
    }
    if (!tool || typeof tool !== "string" || tool.trim() === "") {
      throw new Error("tool must be a non-empty string");
    }

    let bestDecision: PolicyDecision = "prompt";
    let bestPrecedence = -1;
    let bestSpecificity = -1;
    let bestIndex = -1;

    for (const rule of this.rules) {
      if (!matchTool(rule.tool, tool)) continue;
      if (!ruleMatchesContext(rule, agentId, context)) continue;

      const precedence = SCOPE_PRECEDENCE[rule.scope];
      const specificity = toolSpecificity(rule.tool);
      const index = rule._index;

      if (
        precedence > bestPrecedence ||
        (precedence === bestPrecedence && specificity > bestSpecificity) ||
        (precedence === bestPrecedence && specificity === bestSpecificity && index > bestIndex)
      ) {
        bestPrecedence = precedence;
        bestSpecificity = specificity;
        bestIndex = index;
        bestDecision = rule.decision;
      }
    }

    return bestDecision;
  }

  /**
   * Get all registered rules (defensive copies).
   */
  listRules(): PolicyRule[] {
    return this.rules.map((r) => {
      const { _index, ...rule } = r;
      return rule;
    });
  }

  /**
   * Clear all rules (primarily for testing).
   */
  clear(): void {
    this.rules.length = 0;
  }
}