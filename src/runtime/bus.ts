/**
 * Multi-Agent Headless Architecture — Inter-Agent Message Bus (MAH-002).
 *
 * Pure in-process EventBus with publish/subscribe, request/reply, and wildcard topic matching.
 * Zero external dependencies; EventEmitter-style API.
 */

export interface SubscriptionMeta {
  /** The topic that was published to. */
  topic: string;
  /** Optional reply-to address for request/reply pattern. */
  replyTo?: string;
}

export type MessageHandler = (
  payload: unknown,
  meta?: SubscriptionMeta
) => void;

/** Typed error for request/reply timeout. */
export class BusTimeoutError extends Error {
  readonly topic: string;
  readonly timeoutMs: number;

  constructor(topic: string, timeoutMs: number) {
    super(`bus_timeout:${topic}:${timeoutMs}ms`);
    this.name = "BusTimeoutError";
    this.topic = topic;
    this.timeoutMs = timeoutMs;
  }
}

/** Typed error for invalid topic patterns. */
export class InvalidTopicError extends Error {
  readonly topic: string;

  constructor(topic: string, message: string) {
    super(`invalid_topic:${topic}:${message}`);
    this.name = "InvalidTopicError";
    this.topic = topic;
  }
}

interface Subscription {
  id: number;
  pattern: string;
  handler: MessageHandler;
  isWildcard: boolean;
  // For wildcard patterns, the prefix before the trailing '*'
  wildcardPrefix?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

/**
 * In-process event bus for inter-agent communication.
 * Supports exact topic matching and simple trailing wildcards (e.g., 'agent.a1.*', 'fleet.*').
 * Thread-safe for single-threaded JS event loop; not designed for multi-process sharing.
 */
export class EventBus {
  private readonly subscriptions = new Map<string, Subscription[]>();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private subscriptionIdCounter = 0;
  private requestIdCounter = 0;

  /**
   * Publish a message to a topic.
   * Delivers to all subscribers matching the topic (exact or wildcard).
   * @param topic - The topic to publish to (e.g., 'agent.a1.task', 'fleet.broadcast')
   * @param payload - The message payload (any serializable value)
   * @param replyTo - Optional reply-to address for request/reply pattern
   */
  publish(topic: string, payload: unknown, replyTo?: string): void {
    if (!topic || typeof topic !== "string" || topic.trim() === "") {
      throw new InvalidTopicError(topic, "topic must be a non-empty string");
    }

    const normalizedTopic = topic.trim();
    const matchingSubscriptions = this.findMatchingSubscriptions(normalizedTopic);

    for (const sub of matchingSubscriptions) {
      try {
        sub.handler(payload, { topic: normalizedTopic, replyTo });
      } catch (err) {
        // Errors in handlers don't break delivery to other subscribers
        console.error(`[EventBus] Handler error for topic "${normalizedTopic}":`, err);
      }
    }
  }

  /**
   * Subscribe to a topic or wildcard pattern.
   * @param topic - Exact topic (e.g., 'agent.a1.task') or wildcard pattern (e.g., 'agent.a1.*', 'fleet.*')
   * @param handler - Callback invoked with payload and optional metadata
   * @returns Unsubscribe function to remove this subscription
   */
  subscribe(topic: string, handler: MessageHandler): () => void {
    if (!topic || typeof topic !== "string" || topic.trim() === "") {
      throw new InvalidTopicError(topic, "topic must be a non-empty string");
    }
    if (typeof handler !== "function") {
      throw new InvalidTopicError(topic, "handler must be a function");
    }

    const normalizedTopic = topic.trim();
    const isWildcard = normalizedTopic.endsWith(".*");
    const wildcardPrefix = isWildcard ? normalizedTopic.slice(0, -2) : undefined;

    // Validate wildcard pattern: only trailing '.*' allowed, not mid-pattern
    if (normalizedTopic.includes("*")) {
      if (!isWildcard || normalizedTopic.indexOf("*") !== normalizedTopic.length - 1) {
        throw new InvalidTopicError(
          normalizedTopic,
          "wildcard '*' only allowed as trailing '.*' (e.g., 'agent.a1.*')"
        );
      }
      if (wildcardPrefix === "") {
        throw new InvalidTopicError(normalizedTopic, "wildcard pattern cannot be just '.*'");
      }
    }

    const id = ++this.subscriptionIdCounter;
    const subscription: Subscription = {
      id,
      pattern: normalizedTopic,
      handler,
      isWildcard,
      wildcardPrefix,
    };

    const existing = this.subscriptions.get(normalizedTopic) || [];
    existing.push(subscription);
    this.subscriptions.set(normalizedTopic, existing);

    // Return unsubscribe function
    return () => {
      const subs = this.subscriptions.get(normalizedTopic);
      if (subs) {
        const idx = subs.findIndex((s) => s.id === id);
        if (idx !== -1) {
          subs.splice(idx, 1);
          if (subs.length === 0) {
            this.subscriptions.delete(normalizedTopic);
          }
        }
      }
    };
  }

  /**
   * Send a request and wait for a reply.
   * Creates a temporary reply listener on a unique reply-to topic.
   * @param topic - The topic to send the request to
   * @param payload - The request payload
   * @param timeoutMs - Optional timeout in milliseconds (default: 30000)
   * @returns Promise that resolves with the reply payload or rejects with BusTimeoutError
   */
  async requestReply<T = unknown>(
    topic: string,
    payload: unknown,
    timeoutMs: number = 30000
  ): Promise<T> {
    if (!topic || typeof topic !== "string" || topic.trim() === "") {
      throw new InvalidTopicError(topic, "topic must be a non-empty string");
    }
    if (timeoutMs <= 0) {
      throw new InvalidTopicError(topic, "timeoutMs must be positive");
    }

    const normalizedTopic = topic.trim();
    const requestId = `req_${++this.requestIdCounter}_${Date.now()}`;
    const replyTo = `__reply.${requestId}`;

    return new Promise<T>((resolve, reject) => {
      // Set up timeout
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(replyTo);
        reject(new BusTimeoutError(normalizedTopic, timeoutMs));
      }, timeoutMs);

      // Register pending request
      this.pendingRequests.set(replyTo, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout,
      });

      // Publish request with replyTo metadata
      this.publish(normalizedTopic, payload, replyTo);
    });
  }

  /**
   * Send a reply to a request's reply-to address.
   * @param replyTo - The reply-to topic from the request metadata
   * @param payload - The reply payload
   */
  reply(replyTo: string, payload: unknown): void {
    if (!replyTo || typeof replyTo !== "string" || replyTo.trim() === "") {
      throw new InvalidTopicError(replyTo, "replyTo must be a non-empty string");
    }

    const normalizedReplyTo = replyTo.trim();
    const pending = this.pendingRequests.get(normalizedReplyTo);

    if (pending) {
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(normalizedReplyTo);
      pending.resolve(payload);
    }
    // If no pending request, silently ignore (reply to expired/unknown request)
  }

  /**
   * Find all subscriptions matching a topic (exact or wildcard).
   */
  private findMatchingSubscriptions(topic: string): Subscription[] {
    const matches: Subscription[] = [];

    // Exact matches
    const exactSubs = this.subscriptions.get(topic);
    if (exactSubs) {
      matches.push(...exactSubs);
    }

    // Wildcard matches: check all wildcard subscriptions
    for (const [, subs] of this.subscriptions) {
      for (const sub of subs) {
        if (sub.isWildcard && sub.wildcardPrefix !== undefined) {
          if (topic.startsWith(sub.wildcardPrefix) && topic.length > sub.wildcardPrefix.length) {
            matches.push(sub);
          }
        }
      }
    }

    return matches;
  }

  /** Number of active subscriptions. */
  get subscriptionCount(): number {
    let count = 0;
    for (const subs of this.subscriptions.values()) {
      count += subs.length;
    }
    return count;
  }

  /** Number of pending request/reply operations. */
  get pendingRequestCount(): number {
    return this.pendingRequests.size;
  }

  /** Clear all subscriptions and pending requests (primarily for testing). */
  clear(): void {
    // Clear pending request timeouts and reject pending promises
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("bus_cleared"));
    }
    this.pendingRequests.clear();
    this.subscriptions.clear();
  }
}

/** Default singleton instance for convenience. */
export const defaultBus = new EventBus();