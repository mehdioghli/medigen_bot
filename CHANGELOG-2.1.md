# Medigen Bot 2.1

- Preserved the V2 architecture and existing capabilities.
- Added persistent home navigation and folder-specific reply keyboards.
- Added confirmation before deleting folders or content.
- Added teacher referral codes, many-to-many teacher/student links, per-teacher required channels, and teacher admin controls.
- Added VIP tiers, consultation requests, confirmation/cancellation accounting, and support conversations.
- Added admin/teacher broadcast selection and a durable database-backed delivery queue.
- Added a durable mother-channel forwarding queue.
- Added additive Neon migration `db/schema_upgrade_v21.sql`.
- Kept the four existing Netlify environment variables; no new variables are required.
