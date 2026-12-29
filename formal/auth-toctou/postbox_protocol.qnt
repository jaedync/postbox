// Exhaustive formal model of Postbox auth, event ticket, delivery ack,
// peer isolation, and password-rotation TOCTOU protocol.
// Sync commit: e52118449dbd3f32b00ab27d7ade4a4062971c03 (CLI, server and store).
// Every action corresponds to one synchronous handler or lock segment cited to file:line.

module postbox_protocol {
  // Bounds (named constants at top).
  pure val HUB_MODE = true
  pure val HUB_LAN_OPT_IN = false
  pure val LAN_PASSWORDLESS = not(HUB_MODE) or HUB_LAN_OPT_IN  // postbox-cli/src/main.rs:432-441
  pure val MAX_TICKETS = 2
  pure val MAX_LOGIN_OPS = 1
  pure val MAX_REPLAY_OPS = 2
  pure val MAX_PW_OPS = 1

  // Principals:
  // "owner"  -> legitimate human owner
  // "agent1" -> owns local peer "p1"
  // "agent2" -> owns local peer "p2" (untrusted w.r.t. p1 and human gate)
  // "read1"  -> TokenScope::Read (owns no peers)
  // "m2"     -> TokenScope::Relay bound to remote machine "m2" (NOT "m1")
  // "public" -> unauthenticated network caller
  pure val TOKENS = Set("th1", "th2", "ta1", "ta2", "tr1", "trel2")

  // Delivery stage ranks (crates/postbox-store/src/delivery.rs:106-113):
  // 0 = WaitingHuman, 1 = Sent, 2 = Delivered, 3 = PickedUp
  pure val STAGE_WAITING = 0
  pure val STAGE_SENT = 1
  pure val STAGE_DELIVERED = 2
  pure val STAGE_PICKED_UP = 3

  // TOCTOU and password setup checks at 92acdec:
  // - PB-FV01 (federation/auth.rs:379-424, federation/state.rs:380-388,878-915):
  //     snapshot token_cache.generation() before resolve_token and verify under event_tickets.lock()
  // - PB-FV02 (password_auth.rs:565-632):
  //     re-check admin_password_hash under state.store.lock() after PBKDF2
  // - PB-FV03 (password_auth.rs:796-861, auth_settings.rs:546-599):
  //     re-verify caller human token liveness and admin_password_hash CAS inside one IMMEDIATE transaction
  // - Human-only initial password setup (password_auth.rs:801, auth_settings.rs:312):
  //     only Principal::Human may call POST /api/auth/password (including initial Hub setup)
  pure val FIX_PB_FV01_MINT_GEN = true
  pure val FIX_PB_FV02_LOGIN_CAS = true
  pure val FIX_PB_FV03_ROTATE_CAS = true
  // - LAN session (lan_access.rs:180-229, auth_settings.rs:383-431):
  //     re-check admin_password_hash under state.store.lock() and in the transaction that inserts the token
  pure val FIX_PW_REQUIRE_HUMAN = true
  pure val FIX_LAN_SESSION_CAS = true
  // - D1 live stream lease (events.rs, federation/state.rs TokenAuthCache.gen_tx):
  //     open /api/events streams and /api/wait select on token-generation watch and re-verify token liveness
  pure val FIX_D1_LIVE_STREAM_REVOKE = true

  type TokenInfo = {
    exists: bool,
    revoked: bool,
    scope: str,        // "human" | "agent" | "read" | "relay"
    principal: str,    // "owner" | "agent1" | "agent2" | "read1" | "m2"
    holder: str        // actual possessor: "owner" | "stale_human" | "agent1" | "agent2" | "read1" | "m2" | "public"
  }

  type TicketInfo = {
    active: bool,
    consumed: bool,
    token_id: str,
    scope: str,
    principal: str,
    holder: str
  }

  // Pending in-flight POST /api/events/ticket between resolve_token (auth.rs:391) and mint_event_ticket (auth.rs:403)
  type PendingMint = {
    in_flight: bool,
    token_id: str,
    scope: str,
    principal: str,
    holder: str,
    gen_seen: int
  }

  // Pending in-flight POST /api/auth/login across spawn_blocking PBKDF2 (password_auth.rs:565-632)
  // or, with `lan`, POST /api/auth/lan-session between its request checks and the store lock (lan_access.rs:180-229)
  type PendingLogin = {
    in_flight: bool,
    lan: bool,
    pw_epoch_seen: int,
    holder: str
  }

  // Pending in-flight POST /api/auth/password across PBKDF2 awaits (password_auth.rs:796-861)
  // or, with `remove`, POST /api/auth/password/remove across its PBKDF2 await (password_auth.rs:881-907)
  type PendingRotate = {
    in_flight: bool,
    remove: bool,
    caller_tok: str,
    pw_epoch_seen: int,
    configured_seen: bool,
    holder: str
  }

  // Auth & password state (auth_settings.rs:280-599, password_auth.rs:511-907, postbox-store/src/lib.rs:1203-1338)
  var hasConfiguredPassword: bool // SQLite admin_password_hash or POSTBOX_ADMIN_PASSWORD configured
  var pwEpoch: int                // increments each time admin_password_hash is rotated
  var tokenCacheGen: int          // TokenAuthCache.generation (federation/state.rs:23,288)
  var tokens: str -> TokenInfo    // durable SQLite tokens table
  var tickets: int -> TicketInfo  // in-memory FederationState.event_tickets (federation/state.rs:261)
  var nextTicketId: int
  var th2StreamOpen: bool         // active /api/events or /api/wait subscription backed by th2 (events.rs)
  var pendingMint: PendingMint
  var pendingLogin: PendingLogin
  var pendingRotate: PendingRotate
  var loginOps: int
  var pwOps: int

  // Form & delivery state for Thread 1 / Form F1 (artifacts_api.rs:808-1072, forms.rs:69-169, delivery.rs:216-295)
  var formPublished: bool
  var gatePending: bool
  var gateSatisfiedBy: str
  var deliveryStage: int
  var deliveryMaxStage: int

  // Peer traffic & event journal state (events.rs:374-430, 2147-2426; federation/forward.rs:264-474)
  var p1PrivateEventExists: bool
  var replayOps: int

  // Ghost violation detectors
  var humanTokenTakenOver: bool
  var revokedOpenedStream: bool
  var ticketReused: bool
  var stalePasswordMintedHuman: bool
  var unauthorizedPasswordChange: bool
  var deliveryRegressed: bool
  var unrelatedDeliveryAdvanced: bool
  var foreignPeerLeaked: bool
  var foreignRelayForged: bool

  pure val EMPTY_TICKET: TicketInfo = {
    active: false, consumed: false, token_id: "", scope: "", principal: "", holder: ""
  }

  pure val NO_MINT: PendingMint = {
    in_flight: false, token_id: "", scope: "", principal: "", holder: "", gen_seen: 0
  }

  pure val NO_LOGIN: PendingLogin = {
    in_flight: false, lan: false, pw_epoch_seen: 0, holder: ""
  }

  pure val NO_ROTATE: PendingRotate = {
    in_flight: false, remove: false, caller_tok: "", pw_epoch_seen: 0, configured_seen: false, holder: ""
  }

  action keepAuth = all {
    hasConfiguredPassword' = hasConfiguredPassword,
    pwEpoch' = pwEpoch,
    tokenCacheGen' = tokenCacheGen,
    tokens' = tokens,
    tickets' = tickets,
    nextTicketId' = nextTicketId,
    th2StreamOpen' = th2StreamOpen,
    pendingMint' = pendingMint,
    pendingLogin' = pendingLogin,
    pendingRotate' = pendingRotate,
    loginOps' = loginOps,
    pwOps' = pwOps,
  }

  action keepForm = all {
    formPublished' = formPublished,
    gatePending' = gatePending,
    gateSatisfiedBy' = gateSatisfiedBy,
    deliveryStage' = deliveryStage,
    deliveryMaxStage' = deliveryMaxStage,
  }

  action keepGhosts = all {
    humanTokenTakenOver' = humanTokenTakenOver,
    revokedOpenedStream' = revokedOpenedStream,
    ticketReused' = ticketReused,
    stalePasswordMintedHuman' = stalePasswordMintedHuman,
    unauthorizedPasswordChange' = unauthorizedPasswordChange,
    deliveryRegressed' = deliveryRegressed,
    unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
    foreignPeerLeaked' = foreignPeerLeaked,
    foreignRelayForged' = foreignRelayForged,
  }

  action init = all {
    // Model both stored and absent passwords at startup (auth_settings.rs:349-361).
    // th1 = owner primary human session; th2 = secondary human session (may be revoked by owner);
    // ta1 = agent1 (owns p1); ta2 = agent2 (owns p2); tr1 = read1; trel2 = relay bound to machine m2.
    nondet stored = Set(false, true).oneOf()
    hasConfiguredPassword' = stored,
    pwEpoch' = 1,
    tokenCacheGen' = 0,
    tokens' = Map(
      "th1"   -> { exists: true, revoked: false, scope: "human", principal: "owner",  holder: "owner" },
      "th2"   -> { exists: true, revoked: false, scope: "human", principal: "owner",  holder: "stale_human" },
      "ta1"   -> { exists: true, revoked: false, scope: "agent", principal: "agent1", holder: "agent1" },
      "ta2"   -> { exists: true, revoked: false, scope: "agent", principal: "agent2", holder: "agent2" },
      "tr1"   -> { exists: true, revoked: false, scope: "read",  principal: "read1",  holder: "read1" },
      "trel2" -> { exists: true, revoked: false, scope: "relay", principal: "m2",     holder: "m2" }
    ),
    tickets' = Map(1 -> EMPTY_TICKET, 2 -> EMPTY_TICKET),
    nextTicketId' = 1,
    th2StreamOpen' = true,
    pendingMint' = NO_MINT,
    pendingLogin' = NO_LOGIN,
    pendingRotate' = NO_ROTATE,
    loginOps' = 0,
    pwOps' = 0,
    formPublished' = false,
    gatePending' = false,
    gateSatisfiedBy' = "",
    deliveryStage' = STAGE_WAITING,
    deliveryMaxStage' = STAGE_WAITING,
    p1PrivateEventExists' = true,
    replayOps' = 0,
    humanTokenTakenOver' = false,
    revokedOpenedStream' = false,
    ticketReused' = false,
    stalePasswordMintedHuman' = false,
    unauthorizedPasswordChange' = false,
    deliveryRegressed' = false,
    unrelatedDeliveryAdvanced' = false,
    foreignPeerLeaked' = false,
    foreignRelayForged' = false,
  }

  // Action 1: Unauthenticated caller (or agent omitting Authorization) attempts POST /api/auth/login while no
  // password is configured (password_auth.rs:577-582, auth_settings.rs:280-285). PB-BV02: no built-in password
  // exists in any mode, so the server answers 503.
  action attackerUnconfiguredLogin(attacker: str): bool = all {
    attacker == "public" or attacker == "agent2",
    loginOps < MAX_LOGIN_OPS,
    val builtInPassword = false
    val loginSucceeds = (not(hasConfiguredPassword) and builtInPassword)
    if (loginSucceeds) all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens.set("th2", {
        exists: true, revoked: false, scope: "human", principal: "owner", holder: attacker
      }),
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps + 1,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      humanTokenTakenOver' = true,
      revokedOpenedStream' = revokedOpenedStream,
      ticketReused' = ticketReused,
      stalePasswordMintedHuman' = stalePasswordMintedHuman,
      unauthorizedPasswordChange' = unauthorizedPasswordChange,
      deliveryRegressed' = deliveryRegressed,
      unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
      foreignPeerLeaked' = foreignPeerLeaked,
      foreignRelayForged' = foreignRelayForged,
    } else all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps + 1,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 2a: POST /api/auth/login with configured password — Segment 1: read stored_row & enter PBKDF2
  // (password_auth.rs:565-599). Drops store lock across spawn_blocking PBKDF2.
  action loginBeginVerify = all {
    not(pendingLogin.in_flight),
    loginOps < MAX_LOGIN_OPS,
    hasConfiguredPassword,
    all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = { in_flight: true, lan: false, pw_epoch_seen: pwEpoch, holder: "stale_human" },
      pendingRotate' = pendingRotate,
      loginOps' = loginOps + 1,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 2b: POST /api/auth/login — Segment 2: re-lock store, verify admin_password_hash CAS (PB-FV02),
  // and issue human token (password_auth.rs:606-632).
  action loginFinishIssue = all {
    pendingLogin.in_flight,
    not(pendingLogin.lan),
    val hashStillMatches = (not(FIX_PB_FV02_LOGIN_CAS) or (pendingLogin.pw_epoch_seen == pwEpoch))
    val staleMint = (pendingLogin.pw_epoch_seen != pwEpoch)
    if (hashStillMatches) all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens.set("th2", {
        exists: true, revoked: false, scope: "human", principal: "owner", holder: pendingLogin.holder
      }),
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = NO_LOGIN,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      humanTokenTakenOver' = humanTokenTakenOver,
      revokedOpenedStream' = revokedOpenedStream,
      ticketReused' = ticketReused,
      stalePasswordMintedHuman' = (stalePasswordMintedHuman or staleMint),
      unauthorizedPasswordChange' = unauthorizedPasswordChange,
      deliveryRegressed' = deliveryRegressed,
      unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
      foreignPeerLeaked' = foreignPeerLeaked,
      foreignRelayForged' = foreignRelayForged,
    } else all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = NO_LOGIN,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Each entry represents a request after parsing (lan_access/policy.rs:38-81,116-145).
  // A missing peer never matches either peer predicate.
  // xffLan means that the final field on the last X-Forwarded-For line is a bare LAN IP.
  type LanRequest = {
    proxied: bool, peerLan: bool, trusted: bool, xffLan: bool, hostOk: bool, hostMatches: bool
  }
  pure def lanAllowed(accessOn: bool, r: LanRequest): bool =
    accessOn and r.hostOk and (if (r.proxied) (r.trusted and r.xffLan and r.hostMatches) else (r.peerLan and not(r.trusted)))

  // Project eligible requests to one holder after the checks. This preserves the races at issuance.
  pure val DIRECT = { proxied: false, peerLan: true, trusted: false, xffLan: false, hostOk: true, hostMatches: true }
  pure val PROXY = { ...DIRECT, proxied: true, trusted: true, xffLan: true }
  pure val LAN_REQUESTS = Set(
    DIRECT, PROXY, { ...DIRECT, peerLan: false }, { ...DIRECT, hostOk: false },
    { ...DIRECT, trusted: true },
    { ...PROXY, trusted: false }, { ...PROXY, xffLan: false },
    { ...PROXY, hostOk: false }, { ...PROXY, hostMatches: false }
  )

  // Action 2c: Check a same-origin LAN request before the store lock (lan_access.rs:180-202).
  // A request that starts with a password changes nothing. Only open requests can race with setup.
  action lanSessionBegin = all {
    not(pendingLogin.in_flight),
    loginOps < MAX_LOGIN_OPS,
    not(hasConfiguredPassword),
    nondet request = LAN_REQUESTS.oneOf()
    val lanAccessOn = LAN_PASSWORDLESS
    val client = if (request == DIRECT or request == PROXY) "stale_human" else "public"
    all {
      lanAllowed(lanAccessOn, request),
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = { in_flight: true, lan: true, pw_epoch_seen: pwEpoch, holder: client },
      pendingRotate' = pendingRotate,
      loginOps' = loginOps + 1,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 2d: POST /api/auth/lan-session - Segment 2: under state.store.lock(), refuse when a password hash is
  // stored, then insert the human token in one IMMEDIATE transaction (lan_access.rs:205-229, auth_settings.rs:383-431).
  action lanSessionFinish = all {
    pendingLogin.in_flight,
    pendingLogin.lan,
    val stillOpen = (not(FIX_LAN_SESSION_CAS) or not(hasConfiguredPassword))
    val notEntitled = (not(LAN_PASSWORDLESS) or pendingLogin.holder == "public")
    if (stillOpen) all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens.set("th2", {
        exists: true, revoked: false, scope: "human", principal: "owner", holder: pendingLogin.holder
      }),
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = NO_LOGIN,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      humanTokenTakenOver' = (humanTokenTakenOver or notEntitled),
      revokedOpenedStream' = revokedOpenedStream,
      ticketReused' = ticketReused,
      stalePasswordMintedHuman' = (stalePasswordMintedHuman or hasConfiguredPassword),
      unauthorizedPasswordChange' = unauthorizedPasswordChange,
      deliveryRegressed' = deliveryRegressed,
      unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
      foreignPeerLeaked' = foreignPeerLeaked,
      foreignRelayForged' = foreignRelayForged,
    } else all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = NO_LOGIN,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 3a: POST /api/auth/password (initial Hub setup or rotation) - Segment 1:
  // require_human + read stored_row, then drop locks across PBKDF2 awaits (password_auth.rs:796-840).
  // In unconfigured Hub mode, Principal::Human may start initial setup (hasConfiguredPassword stays false
  // until atomic commit); non-human callers are blocked by require_human and rotate_password_hash_atomic.
  action pwRotateBegin(callerTok: str): bool = all {
    Set("th1", "th2", "ta2").contains(callerTok),
    not(pendingRotate.in_flight),
    pwOps < MAX_PW_OPS,
    tokens.get(callerTok).exists,
    not(tokens.get(callerTok).revoked),
    (not(FIX_PW_REQUIRE_HUMAN) or tokens.get(callerTok).scope == "human"),
    all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = {
        in_flight: true,
        remove: false,
        caller_tok: callerTok,
        pw_epoch_seen: pwEpoch,
        configured_seen: hasConfiguredPassword,
        holder: tokens.get(callerTok).holder
      },
      loginOps' = loginOps,
      pwOps' = pwOps + 1,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 3b: POST /api/auth/password (initial Hub setup or rotation) - Segment 2:
  // re-lock store and run rotate_password_hash_atomic inside one IMMEDIATE SQLite transaction
  // verifying caller human liveness + expected password hash CAS (PB-FV03)
  // (password_auth.rs:841-861; auth_settings.rs:546-599; lib.rs:319-328).
  // Note: MAX_PW_OPS = 1 models caller-revocation TOCTOU cleanly; concurrent dual-setup and
  // dual-rotation hash CAS are tested live in crates/postbox-server/tests/integration/w12c_toctou_fixes.rs.
  action pwRotateCommit = all {
    pendingRotate.in_flight,
    not(pendingRotate.remove),
    val callerTok = pendingRotate.caller_tok
    val callerNotHuman = (tokens.get(callerTok).scope != "human")
    val callerWasRevoked = tokens.get(callerTok).revoked
    val epochChanged = (pendingRotate.pw_epoch_seen != pwEpoch)
    val configuredChanged = (pendingRotate.configured_seen != hasConfiguredPassword)
    val allowedToCommit = (
      not(FIX_PB_FV03_ROTATE_CAS) or
      (not(callerWasRevoked) and not(epochChanged) and not(configuredChanged) and (not(FIX_PW_REQUIRE_HUMAN) or not(callerNotHuman)))
    )
    val revokedSet = TOKENS.filter(id =>
      id != callerTok and tokens.get(id).exists and not(tokens.get(id).revoked) and tokens.get(id).scope == "human"
    )
    val purgeTicketsOnRevoke = true
    if (allowedToCommit) all {
      hasConfiguredPassword' = true,
      pwEpoch' = pwEpoch + 1,
      // auth_settings.rs:595-597 notifies only when changed > 0
      tokenCacheGen' = if (revokedSet.size() > 0) tokenCacheGen + 1 else tokenCacheGen,
      tokens' = TOKENS.mapBy(id =>
        if (revokedSet.contains(id)) { ...tokens.get(id), revoked: true } else tokens.get(id)
      ),
      tickets' = Set(1, 2).mapBy(tid =>
        val t = tickets.get(tid)
        if (purgeTicketsOnRevoke and t.active and revokedSet.contains(t.token_id)) EMPTY_TICKET else t
      ),
      nextTicketId' = nextTicketId,
      th2StreamOpen' = if (FIX_D1_LIVE_STREAM_REVOKE and revokedSet.contains("th2")) false else th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = NO_ROTATE,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      humanTokenTakenOver' = (humanTokenTakenOver or callerNotHuman),
      revokedOpenedStream' = revokedOpenedStream,
      ticketReused' = ticketReused,
      stalePasswordMintedHuman' = stalePasswordMintedHuman,
      unauthorizedPasswordChange' = (unauthorizedPasswordChange or callerWasRevoked),
      deliveryRegressed' = deliveryRegressed,
      unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
      foreignPeerLeaked' = foreignPeerLeaked,
      foreignRelayForged' = foreignRelayForged,
    } else all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = NO_ROTATE,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Settings and removal share the LAN and environment checks (password_auth.rs:716-732,864-894).
  // A stored row takes precedence over the environment, but neither may be ignored for removal.
  pure def canRemovePassword(stored: bool, env: bool): bool =
    LAN_PASSWORDLESS and stored and not(env)

  pure val removalStatusCorrect = all {
    canRemovePassword(true, false) == (not(HUB_MODE) or HUB_LAN_OPT_IN),
    not(canRemovePassword(false, false)),
    not(canRemovePassword(true, true)),
    not(canRemovePassword(false, true)),
  }

  // Action 3c: Begin verification of a stored password (password_auth.rs:881-894).
  // Reading the current row must not change the password state.
  action passwordRemoveBegin(callerTok: str): bool = all {
    Set("th1", "th2", "ta2").contains(callerTok),
    not(pendingRotate.in_flight),
    pwOps < MAX_PW_OPS,
    tokens.get(callerTok).exists,
    not(tokens.get(callerTok).revoked),
    (not(FIX_PW_REQUIRE_HUMAN) or tokens.get(callerTok).scope == "human"),
    all {
      canRemovePassword(hasConfiguredPassword, false),
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = {
        in_flight: true,
        remove: true,
        caller_tok: callerTok,
        pw_epoch_seen: pwEpoch,
        configured_seen: true,
        holder: tokens.get(callerTok).holder
      },
      loginOps' = loginOps,
      pwOps' = pwOps + 1,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 3d: POST /api/auth/password/remove - Segment 2: re-verify the caller and the expected hash, then delete
  // the hash in one IMMEDIATE transaction (password_auth.rs:896-900, auth_settings.rs:452-475,289-321).
  action passwordRemoveCommit = all {
    pendingRotate.in_flight,
    pendingRotate.remove,
    val callerTok = pendingRotate.caller_tok
    val callerNotHuman = (tokens.get(callerTok).scope != "human")
    val callerWasRevoked = tokens.get(callerTok).revoked
    val hashChanged = (pendingRotate.pw_epoch_seen != pwEpoch or not(hasConfiguredPassword))
    val reverifyCallerAndHash = true
    val allowedToCommit = (not(reverifyCallerAndHash) or (not(callerWasRevoked) and not(callerNotHuman) and not(hashChanged)))
    if (allowedToCommit) all {
      hasConfiguredPassword' = false,
      pwEpoch' = pwEpoch + 1,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = NO_ROTATE,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      humanTokenTakenOver' = (humanTokenTakenOver or callerNotHuman),
      revokedOpenedStream' = revokedOpenedStream,
      ticketReused' = ticketReused,
      stalePasswordMintedHuman' = stalePasswordMintedHuman,
      unauthorizedPasswordChange' = (unauthorizedPasswordChange or callerWasRevoked or hashChanged or not(LAN_PASSWORDLESS)),
      deliveryRegressed' = deliveryRegressed,
      unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
      foreignPeerLeaked' = foreignPeerLeaked,
      foreignRelayForged' = foreignRelayForged,
    } else all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = NO_ROTATE,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 4: DELETE /api/tokens/{id} (federation/auth.rs:1098-1122) OR POST /api/auth/logout (password_auth.rs:668-712).
  // Fires store.on_token_revoked_ids (lib.rs:319-328): increments tokenCacheGen and purges matching tickets.
  action revokeOrLogoutToken(tid: str): bool = all {
    TOKENS.contains(tid),
    tokens.get(tid).exists,
    not(tokens.get(tid).revoked),
    val purgeTicketsOnRevoke = true
    all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen + 1,
      tokens' = tokens.set(tid, { ...tokens.get(tid), revoked: true }),
      tickets' = Set(1, 2).mapBy(tk =>
        val rec = tickets.get(tk)
        if (purgeTicketsOnRevoke and rec.active and rec.token_id == tid) EMPTY_TICKET else rec
      ),
      nextTicketId' = nextTicketId,
      th2StreamOpen' = if (FIX_D1_LIVE_STREAM_REVOKE and tid == "th2") false else th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 5a: POST /api/events/ticket — Segment 1: snapshot token_cache_generation and resolve_token
  // (federation/auth.rs:388-401).
  action ticketBeginMint(tid: str): bool = all {
    TOKENS.contains(tid),
    not(pendingMint.in_flight),
    nextTicketId <= MAX_TICKETS,
    tokens.get(tid).exists,
    not(tokens.get(tid).revoked),
    val tok = tokens.get(tid)
    all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = {
        in_flight: true,
        token_id: tid,
        scope: tok.scope,
        principal: tok.principal,
        holder: tok.holder,
        gen_seen: tokenCacheGen
      },
      pendingLogin' = pendingLogin,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 5b: POST /api/events/ticket — Segment 2: FederationState::mint_event_ticket verifies
  // token_cache.generation() == expected_gen under event_tickets.lock() (PB-FV01)
  // (federation/auth.rs:402-422, federation/state.rs:878-915).
  action ticketFinishMint = all {
    pendingMint.in_flight,
    val genStillFresh = (not(FIX_PB_FV01_MINT_GEN) or (pendingMint.gen_seen == tokenCacheGen))
    if (genStillFresh) all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets.set(nextTicketId, {
        active: true,
        consumed: false,
        token_id: pendingMint.token_id,
        scope: pendingMint.scope,
        principal: pendingMint.principal,
        holder: pendingMint.holder
      }),
      nextTicketId' = nextTicketId + 1,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = NO_MINT,
      pendingLogin' = pendingLogin,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    } else all {
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets,
      nextTicketId' = nextTicketId,
      th2StreamOpen' = th2StreamOpen,
      pendingMint' = NO_MINT,
      pendingLogin' = pendingLogin,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 6: Open GET /api/events or /api/events/replay with ?ticket=<tk>
  // (federation/state.rs:919-943 resolve_event_ticket; auth.rs:287-292).
  action openStreamWithTicket(tk: int): bool = all {
    Set(1, 2).contains(tk),
    val rec = tickets.get(tk)
    val consumeSingleUse = true
    val boundTokRevoked = tokens.get(rec.token_id).revoked
    val alreadyUsed = rec.consumed
    all {
      rec.active,
      hasConfiguredPassword' = hasConfiguredPassword,
      pwEpoch' = pwEpoch,
      tokenCacheGen' = tokenCacheGen,
      tokens' = tokens,
      tickets' = tickets.set(tk, if (consumeSingleUse) EMPTY_TICKET else { ...rec, consumed: true }),
      nextTicketId' = nextTicketId,
      th2StreamOpen' = if (rec.token_id == "th2" and not(boundTokRevoked) and not(alreadyUsed)) true else th2StreamOpen,
      pendingMint' = pendingMint,
      pendingLogin' = pendingLogin,
      pendingRotate' = pendingRotate,
      loginOps' = loginOps,
      pwOps' = pwOps,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      humanTokenTakenOver' = humanTokenTakenOver,
      revokedOpenedStream' = (revokedOpenedStream or boundTokRevoked),
      ticketReused' = (ticketReused or alreadyUsed),
      stalePasswordMintedHuman' = stalePasswordMintedHuman,
      unauthorizedPasswordChange' = unauthorizedPasswordChange,
      deliveryRegressed' = deliveryRegressed,
      unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
      foreignPeerLeaked' = foreignPeerLeaked,
      foreignRelayForged' = foreignRelayForged,
    }
  }

  // Action 7: Publish interactive form on thread T1 (artifacts_api.rs, delivery.rs:216-295).
  action publishForm = all {
    not(formPublished),
    all {
      keepAuth,
      formPublished' = true,
      gatePending' = true,
      gateSatisfiedBy' = "",
      deliveryStage' = STAGE_WAITING,
      deliveryMaxStage' = STAGE_WAITING,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 8: Submit form answer via POST /api/artifacts/{id}/answers with token `tid`
  // (artifacts_api.rs:808-1072, forms.rs:69-169, require_human_principal).
  action submitFormAnswer(tid: str): bool = all {
    TOKENS.contains(tid),
    formPublished,
    gatePending,
    tokens.get(tid).exists,
    not(tokens.get(tid).revoked),
    val tok = tokens.get(tid)
    val requireHuman = (tok.scope == "human")
    if (requireHuman) all {
      keepAuth,
      formPublished' = formPublished,
      gatePending' = false,
      gateSatisfiedBy' = tok.holder,
      deliveryStage' = STAGE_SENT,
      deliveryMaxStage' = if (STAGE_SENT > deliveryMaxStage) STAGE_SENT else deliveryMaxStage,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    } else all {
      keepAuth,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      keepGhosts,
    }
  }

  // Action 9: Explicit delivery ack via POST /api/threads/{id}/delivery/ack
  // (password_auth.rs:910-1024, delivery.rs:216-295).
  action explicitDeliveryAck(tid: str, reqStage: int): bool = all {
    TOKENS.contains(tid),
    Set(STAGE_DELIVERED, STAGE_PICKED_UP).contains(reqStage),
    formPublished,
    deliveryStage >= STAGE_SENT,
    tokens.get(tid).exists,
    not(tokens.get(tid).revoked),
    tokens.get(tid).scope == "agent",
    val monotonicGuard = (
      (reqStage == STAGE_DELIVERED and deliveryStage == STAGE_SENT) or
      (reqStage == STAGE_PICKED_UP and (deliveryStage == STAGE_SENT or deliveryStage == STAGE_DELIVERED))
    )
    val nextStage = if (monotonicGuard) reqStage else deliveryStage
    val regressed = (nextStage < deliveryMaxStage)
    val nextMax = if (nextStage > deliveryMaxStage) nextStage else deliveryMaxStage
    all {
      keepAuth,
      formPublished' = formPublished,
      gatePending' = gatePending,
      gateSatisfiedBy' = gateSatisfiedBy,
      deliveryStage' = nextStage,
      deliveryMaxStage' = nextMax,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      humanTokenTakenOver' = humanTokenTakenOver,
      revokedOpenedStream' = revokedOpenedStream,
      ticketReused' = ticketReused,
      stalePasswordMintedHuman' = stalePasswordMintedHuman,
      unauthorizedPasswordChange' = unauthorizedPasswordChange,
      deliveryRegressed' = (deliveryRegressed or regressed),
      unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
      foreignPeerLeaked' = foreignPeerLeaked,
      foreignRelayForged' = foreignRelayForged,
    }
  }

  // Action 10: GET /api/events/replay (events.rs:2147-2426, JournalFilter::allows_visibility :374-430).
  action eventsReplay(tid: str, target: str): bool = all {
    TOKENS.contains(tid),
    Set("all", "peer_p1", "thread_1").contains(target),
    replayOps < MAX_REPLAY_OPS,
    tokens.get(tid).exists,
    not(tokens.get(tid).revoked),
    tokens.get(tid).scope != "relay", // auth_scope_middleware blocks Relay from GET /api/events/replay (auth.rs:337-347)
    val tok = tokens.get(tid)
    val targetAccessAllowed = (
      if (tok.scope == "human") true
      else if (tok.scope == "agent") (if (target == "peer_p1") (tok.principal == "agent1") else true)
      else (target != "peer_p1")
    )
    val filterIsolatesAll = true
    val seesP1Private = (
      targetAccessAllowed and p1PrivateEventExists and (
        if (target == "thread_1") false
        else if (tok.scope == "human") true
        else if (not(filterIsolatesAll)) true
        else if (tok.scope == "agent") (tok.principal == "agent1")
        else false
      )
    )
    val leaked = (seesP1Private and tok.scope != "human" and tok.principal != "agent1")
    val requireExplicitTargetForDelivery = true
    val shouldAdvanceDelivery = (
      targetAccessAllowed and
      tok.scope == "agent" and
      formPublished and
      deliveryStage == STAGE_SENT and
      (if (requireExplicitTargetForDelivery) (target == "thread_1") else (target == "thread_1" or target == "all"))
    )
    val nextStage = if (shouldAdvanceDelivery) STAGE_DELIVERED else deliveryStage
    val badAllAdvance = (shouldAdvanceDelivery and target == "all")
    all {
      keepAuth,
      formPublished' = formPublished,
      gatePending' = gatePending,
      gateSatisfiedBy' = gateSatisfiedBy,
      deliveryStage' = nextStage,
      deliveryMaxStage' = if (nextStage > deliveryMaxStage) nextStage else deliveryMaxStage,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps + 1,
      humanTokenTakenOver' = humanTokenTakenOver,
      revokedOpenedStream' = revokedOpenedStream,
      ticketReused' = ticketReused,
      stalePasswordMintedHuman' = stalePasswordMintedHuman,
      unauthorizedPasswordChange' = unauthorizedPasswordChange,
      deliveryRegressed' = deliveryRegressed,
      unrelatedDeliveryAdvanced' = (unrelatedDeliveryAdvanced or badAllAdvance),
      foreignPeerLeaked' = (foreignPeerLeaked or leaked),
      foreignRelayForged' = foreignRelayForged,
    }
  }

  // Action 11: POST /api/federation/forward claiming remote sender "remote@m1"
  // (federation/forward.rs:264-474, enforce_forward_sender :392-426, validation.rs:61-90).
  // Hardened PB-B01 guard: requires Human or Relay bound specifically to machine "m1" (NOT Agent, NOT Relay for "m2").
  action federationForwardForeign(tid: str): bool = all {
    TOKENS.contains(tid),
    tokens.get(tid).exists,
    not(tokens.get(tid).revoked),
    val tok = tokens.get(tid)
    val allowAgentRelay = false
    val checkRelayMachineBinding = true
    val allowed = (
      tok.scope == "human" or
      (allowAgentRelay and tok.scope == "agent") or
      (tok.scope == "relay" and (not(checkRelayMachineBinding) or tok.principal == "m1"))
    )
    val forged = (allowed and tok.scope != "human" and tok.principal != "m1")
    all {
      keepAuth,
      keepForm,
      p1PrivateEventExists' = p1PrivateEventExists,
      replayOps' = replayOps,
      humanTokenTakenOver' = humanTokenTakenOver,
      revokedOpenedStream' = revokedOpenedStream,
      ticketReused' = ticketReused,
      stalePasswordMintedHuman' = stalePasswordMintedHuman,
      unauthorizedPasswordChange' = unauthorizedPasswordChange,
      deliveryRegressed' = deliveryRegressed,
      unrelatedDeliveryAdvanced' = unrelatedDeliveryAdvanced,
      foreignPeerLeaked' = foreignPeerLeaked,
      foreignRelayForged' = (foreignRelayForged or forged),
    }
  }

  action step = any {
    nondet att = Set("public", "agent2").oneOf()
    attackerUnconfiguredLogin(att),
    loginBeginVerify,
    loginFinishIssue,
    lanSessionBegin,
    lanSessionFinish,
    nondet pt = Set("th1", "th2", "ta2").oneOf()
    pwRotateBegin(pt),
    pwRotateCommit,
    nondet rm = Set("th1", "th2", "ta2").oneOf()
    passwordRemoveBegin(rm),
    passwordRemoveCommit,
    nondet rt = TOKENS.oneOf()
    revokeOrLogoutToken(rt),
    nondet mt = TOKENS.oneOf()
    ticketBeginMint(mt),
    ticketFinishMint,
    nondet tk = Set(1, 2).oneOf()
    openStreamWithTicket(tk),
    publishForm,
    nondet st = TOKENS.oneOf()
    submitFormAnswer(st),
    nondet at = TOKENS.oneOf()
    nondet rs = Set(STAGE_DELIVERED, STAGE_PICKED_UP).oneOf()
    explicitDeliveryAck(at, rs),
    nondet rpt = TOKENS.oneOf()
    nondet tgt = Set("all", "peer_p1", "thread_1").oneOf()
    eventsReplay(rpt, tgt),
    nondet ft = TOKENS.oneOf()
    federationForwardForeign(ft),
  }

  // ---- Safety Invariants ----

  // Inv 1: via: human is never minted for or satisfied by an Agent or Public caller.
  val AgentCannotSatisfyHumanGate = all {
    not(humanTokenTakenOver),
    (gateSatisfiedBy == "" or gateSatisfiedBy == "owner" or gateSatisfiedBy == "stale_human"),
  }

  // Inv 2: Password login, rotation and removal are atomic across PBKDF2 async yields (PB-FV02, PB-FV03), a LAN
  // session requires an open LAN. Only a live human can remove the stored password with LAN access enabled.
  val PasswordRotationAtomic = all {
    not(stalePasswordMintedHuman),
    removalStatusCorrect,
    not(unauthorizedPasswordChange),
  }

  // Inv 3: Revocation/logout/password-rotation invalidates tickets atomically (PB-FV01, PB-B04);
  // a revoked token (or any ticket minted for it) can NEVER open a new stream, and tickets are single-use.
  val RevokedTokenCannotOpenNewStream = all {
    not(revokedOpenedStream),
    not(ticketReused),
  }

  // Inv 4: Delivery stage is monotonic (Sent -> Delivered -> PickedUp never regresses)
  // and SubscriptionTarget::All never advances unrelated form deliveries.
  val DeliveryStageMonotonic = all {
    not(deliveryRegressed),
    not(unrelatedDeliveryAdvanced),
    deliveryStage == deliveryMaxStage,
  }

  // Inv 5: Non-owner Agent/Read never observes foreign peer messages or correlation_id,
  // and neither Agent nor a Relay bound to m2 can forge foreign m1 relays via POST /api/federation/forward.
  val NoForeignPeerLeak = all {
    not(foreignPeerLeaked),
    not(foreignRelayForged),
  }

  // Inv 6: Once a token is revoked (via DELETE /api/tokens, logout, or password rotation),
  // any open /api/events stream or /api/wait subscription backed by that token closes immediately (D1).
  val RevokedTokenClosesOpenStream = not(th2StreamOpen and tokens.get("th2").revoked)
}
