# API freeze list

Existing dashboard, MCP, and REST clients must keep working while persistence moves.
Additive fields and operations are allowed. Removing or renaming any item below is a breaking change and needs team sign-off.

## Auth

- GraphQL `login(input: LoginInput!): LoginResponse` with `accessToken`, `role`, `scopes`, `user`, `expiresIn`
- GraphQL `register`, `logout`, `me`, `requestPasswordReset`, `forgotPassword`, `resetPassword`
- Cookies `AVA_RT` and `AVA_SSO`
- REST `Authorization: Bearer <token>`
- Renewed access headers `X-Access-Token` and `X-Access-Token-Expires-In`
- OAuth: `GET|POST /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke`, `GET /oauth/userinfo`

## GraphQL operations

- Users: `me`, `users`, `oauthClient`, `createUser`, `updateUser`, `deleteUser`, `generateUserAccessToken`, `login`, `register`, `logout`
- Payments: `fetchPublicPlans`, `fetchPlans`, `subscriptionHistory`, `startFreeTrail`, `startSubscription`, `upgradeSubscription`, `downgradeSubscription`, `cancelSubscription`, `pauseSubscription`, `resumeSubscription`, `purchaseTopup`
- Credits: `me { business { credits } }` and `BusinessCredits { freeTrailClaimed freeTrailExpiry currentSubscription active balance carryForward lastUpdated }`
- Leads: `fetchleadsTemplates`, `fetchLeadFacets`, `fetchLeads`, `validateBulkCreateLeads`, `createLead`, `contactLead`
- Conversations: `conversations`, `updateConversationConfig`, `updateConversationStatus`, `deleteConversation`
- Messages: `fetchMessages`, `fetchCallSessions`, `fetchRecording`, `deleteMessage`, `deleteCallSession`
- Types keep Mongo-shaped `_id` fields

## REST

- `GET|POST /lead`, `GET|PATCH /lead/:id`, `POST /lead/contact`
- `GET /conversation`, `GET /conversation/:id`, `GET /conversation/:id/messages`, `GET /conversation/:id/call-sessions`, `PATCH /conversation/human-handoff/:id`
- `GET|POST /campaign`, `GET /campaign/:id`
- `GET /channel`
- `POST /v1/jev`, `POST /v1/openai` with 402 `{ success, message, balance }` when credits are low
- `GET|POST|DELETE /mcp`
- Success envelope `{ success, message, data }`

## Webhooks (Nodejs_lambdaFn)

- `POST /webhook/razorpay` with `x-razorpay-signature`
- `POST /webhook/exotel/call/status`, `GET|POST /webhook/exotel/passthru`
- `POST /webhook/voicelink`
- `GET|POST /webhook/:channel`, `POST /webhook/:channel/:channelId`
