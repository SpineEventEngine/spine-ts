/*
 * Copyright 2026, CodeMatters. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License. You may obtain a copy of the License at
 *
 * https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License
 * is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express
 * or implied. See the License for the specific language governing permissions and limitations under
 * the License.
 */

import type {
  AuthorizationPolicy,
  Clock,
  ContextResolver,
  OpaqueSessionCookies,
  RequestCredential,
  SessionResolver,
  SubscriptionBindings,
  SubscriptionGatewayLimits,
  SubscriptionRelayLimits,
} from "@spine-event-engine/auth";
import type { ReaderProofIssuer } from "@spine-event-engine/core/spi/reader-forwarding";
import type { NodeDiscovery } from "@spine-event-engine/deployment";

/**
 * Declares duplicate-sensitive names consumed by one fixed browser integration.
 */
export interface BrowserCredentialAdmission {
  // prettier-ignore

  /**
   * HTTP CSRF field names, compared without case.
   */
  readonly csrfHeaderNames: readonly string[];

  /**
   * Cookie names that independently select a primary credential.
   */
  readonly credentialCookieNames: readonly string[];

  /**
   * Supporting CSRF or protocol-state cookie names.
   */
  readonly stateCookieNames: readonly string[];
}

/**
 * Reads an admitted request without consuming its RPC body.
 */
export interface BrowserCredentialReader {
  // prettier-ignore

  /**
   * Fixed names from the same configuration used for extraction.
   */
  readonly admission: BrowserCredentialAdmission;

  /**
   * Reads a credential, absence or terminal rejection; errors mean unavailable.
   * @param request Immutable raw headers, HTTP method and request-local parsed URL.
   * @returns Credential, undefined absence, or a terminal rejected result.
   */
  read(request: {
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
    readonly method: string;
    readonly url: URL;
  }): Promise<RequestCredential | undefined | { readonly kind: "rejected" }>;
}

/**
 * Selects exactly one admission mode and binding ownership for a browser host.
 */
export type BrowserAdmission =
  | {
      // prettier-ignore

      /**
       * Resolves authenticated application sessions from incoming credentials.
       */
      readonly sessions: SessionResolver;

      /**
       * Excludes intentionally public admission from authenticated mode.
       */
      readonly publicAccess?: never;

      /**
       * Optionally supplies application-owned authenticated subscription bindings.
       */
      readonly bindings?: SubscriptionBindings;
    }
  | {
      // prettier-ignore

      /**
       * Excludes session resolution from framework-owned public admission.
       */
      readonly sessions?: never;

      /**
       * Enables intentionally public admission and framework-owned bindings.
       */
      readonly publicAccess: true;

      /**
       * Excludes bindings because public admission owns them process-locally.
       */
      readonly bindings?: never;
    };

/**
 * Describes one fixed backend or ordered fixed backend set for browser forwarding.
 */
export type BrowserBackend =
  | {
      // prettier-ignore

      /**
       * Supplies one canonical HTTP(S) backend origin.
       */
      readonly baseUrl: string;

      /**
       * Excludes a multi-backend set when one backend is supplied.
       */
      readonly baseUrls?: never;
    }
  | {
      // prettier-ignore

      /**
       * Excludes a single backend when a fixed backend set is supplied.
       */
      readonly baseUrl?: never;

      /**
       * Supplies a non-empty ordered set of canonical HTTP(S) backend origins.
       */
      readonly baseUrls: readonly [string, ...string[]];
    };

/**
 * Collects collaborators and listener settings for a browser gateway.
 */
export interface BrowserServerCollaborators {
  // prettier-ignore

  /**
   * Public listener host; defaults to local loopback.
   */
  readonly host?: string;

  /**
   * Public listener port; defaults to an ephemeral port.
   */
  readonly port?: number;

  /**
   * Maximum accepted RPC request bytes. Omit to use the Connect maximum.
   */
  readonly readMaxBytes?: number;

  /**
   * Produces operation-bound reader assertions for the configured application node.
   */
  readonly forwardingProof?: ReaderProofIssuer;

  /**
   * Sends unsigned reader facts to an application listener restricted to trusted callers.
   */
  readonly forwarding?: "trusted-network";

  /**
   * Maximum response or auth callback bytes. Omit to use the Connect maximum.
   */
  readonly writeMaxBytes?: number;

  /**
   * Limits simultaneous client starts and child subscription starts when supplied.
   * Each free slot admits the next start immediately.
   */
  readonly maxConcurrentStarts?: number;

  /**
   * Limits the wait for each backend cancellation in milliseconds when supplied.
   * A timeout reports incomplete cleanup. A later successful result clears that failure.
   */
  readonly childCleanupTimeoutMs?: number;

  /**
   * Optional bounds for the Gateway and its built-in in-memory bindings.
   * Configure a separately supplied binding store in its constructor.
   */
  readonly subscriptionLimits?: SubscriptionGatewayLimits;

  /**
   * Optional message and byte bounds for each stream of subscription updates.
   * Exceeding either closes the stream with ResourceExhausted.
   */
  readonly subscriptionRelay?: SubscriptionRelayLimits;

  /**
   * Fixed canonical HTTP(S) backends for standalone forwarding.
   */
  readonly backend?: BrowserBackend;

  /**
   * Complete-snapshot backend discovery for standalone forwarding.
   */
  readonly discovery?: NodeDiscovery;

  /**
   * Exact, bounded application auth callbacks; never a general router.
   */
  readonly authRoutes?: readonly BrowserAuthRoute[];

  /**
   * Maximum concurrently admitted auth callbacks; defaults to 64.
   */
  readonly maxActiveAuthRequests?: number;

  /**
   * Exact canonical HTTP(S) origins permitted to call Spine RPCs.
   */
  readonly origins: readonly string[];

  /**
   * Authorizes every decoded operation after admission.
   */
  readonly authorize: AuthorizationPolicy["authorize"];

  /**
   * Rebuilds trusted actor and tenant facts independently of browser input.
   */
  readonly contexts: ContextResolver;

  /**
   * Trusted clock for gateway and durable-subscription decisions.
   */
  readonly clock: Clock;

  /**
   * Strict opaque-cookie extraction alongside exact bearer credentials.
   */
  readonly cookies?: OpaqueSessionCookies;

  /**
   * Replaceable browser credential reader; cannot be combined with legacy cookies.
   */
  readonly credentials?: BrowserCredentialReader;
}

/**
 * Supplies options for a combined loopback-native browser host or a standalone gateway.
 */
export type BrowserServerOptions = BrowserServerCollaborators & BrowserAdmission;

/**
 * Browser options for a gateway that does not wrap a local native server.
 *
 * A standalone gateway must forward to fixed backends or discovery; it can
 * never expose an empty routing surface.
 */
export type StandaloneBrowserServerOptions = BrowserServerOptions &
  (
    | {
        // prettier-ignore

        /**
         * Supplies fixed backends when discovery is optional.
         */
        readonly backend: BrowserBackend;

        /**
         * Optionally supplements the fixed backend set with discovery.
         */
        readonly discovery?: NodeDiscovery;
      }
    | {
        // prettier-ignore

        /**
         * Optionally supplies fixed backends alongside required discovery.
         */
        readonly backend?: BrowserBackend;

        /**
         * Supplies required discovery when no fixed backend is configured.
         */
        readonly discovery: NodeDiscovery;
      }
  );

/**
 * Defines one bounded application authentication callback exposed by a browser gateway.
 */
export interface BrowserAuthRoute {
  // prettier-ignore

  /**
   * Accepted method; auth routes only support GET or POST.
   */
  readonly method: "GET" | "POST";

  /**
   * Exact canonical non-root path; reserved Spine RPC paths are forbidden.
   */
  readonly path: string;

  /**
   * Exact canonical origins allowed for this callback.
   */
  readonly origins: readonly string[];

  /**
   * Permits origin-less callback navigation when the trusted route validates protocol state.
   */
  readonly allowMissingOrigin?: boolean;

  /**
   * Positive request-body limit, capped at the transport bound.
   */
  readonly maxRequestBytes: number;

  /**
   * Positive callback deadline in milliseconds.
   */
  readonly timeoutMs: number;

  /**
   * Fixed duplicate-sensitive names consumed by this route's auth engine.
   */
  readonly admission: BrowserCredentialAdmission;

  /**
   * Invokes the bounded callback only after origin and body admission.
   *
   * @param request Admitted callback request.
   * @param signal Aborts when the callback deadline expires or the client disconnects.
   * @returns A bounded callback response.
   */
  readonly onRequest: (request: Request, signal: AbortSignal) => Response | Promise<Response>;
}
