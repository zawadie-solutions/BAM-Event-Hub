-- BAM Events Hub - MySQL / MariaDB (InnoDB) schema
-- All timestamps (created_at, *_at) are stored in UTC.
-- Party dates/times (party_date, start_time, end_time) are stored in the STORE's local time
-- (see stores.timezone).

CREATE TABLE IF NOT EXISTS stores (
  id                 INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name               VARCHAR(150) NOT NULL,
  slug               VARCHAR(80)  NOT NULL UNIQUE,
  address            VARCHAR(255) NULL,
  phone              VARCHAR(40)  NULL,
  email              VARCHAR(190) NULL,
  timezone           VARCHAR(64)  NOT NULL DEFAULT 'America/New_York',
  max_concurrent     TINYINT UNSIGNED NOT NULL DEFAULT 1,   -- simultaneous parties (1-3)
  party_minutes      SMALLINT UNSIGNED NOT NULL DEFAULT 120,
  buffer_minutes     SMALLINT UNSIGNED NOT NULL DEFAULT 30, -- setup/cleanup between parties
  slot_interval_min  SMALLINT UNSIGNED NOT NULL DEFAULT 60, -- how often a party may start
  min_notice_hours   SMALLINT UNSIGNED NOT NULL DEFAULT 48,
  one_party_per_day  TINYINT(1) NOT NULL DEFAULT 1,   -- each party space hosts one party per day
  max_advance_days   SMALLINT UNSIGNED NOT NULL DEFAULT 120,
  payment_mode       ENUM('full','deposit') NOT NULL DEFAULT 'deposit',
  -- Stripe Connect: each franchise store is paid into its own Stripe account (direct charges).
  stripe_account_id        VARCHAR(255) NULL,
  stripe_charges_enabled   TINYINT(1) NOT NULL DEFAULT 0,  -- Stripe lets the store take payments
  stripe_payouts_enabled   TINYINT(1) NOT NULL DEFAULT 0,  -- Stripe pays out to the store's bank
  stripe_details_submitted TINYINT(1) NOT NULL DEFAULT 0,  -- the owner finished Stripe's sign-up pages
  gcal_calendar_id   VARCHAR(255) NULL,
  gcal_refresh_token TEXT NULL,          -- encrypted with APP_SECRET
  gcal_connected_email VARCHAR(190) NULL,
  gcal_busy_blocks   TINYINT(1) NOT NULL DEFAULT 1, -- treat external Google busy time as unavailable
  landing_headline   VARCHAR(150) NULL,   -- the store's own landing page (/s/<slug>)
  landing_intro      TEXT NULL,
  is_active         TINYINT(1) NOT NULL DEFAULT 1,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS store_hours (
  store_id   INT UNSIGNED NOT NULL,
  weekday    TINYINT UNSIGNED NOT NULL,  -- 0 = Sunday ... 6 = Saturday
  open_time  TIME NOT NULL,
  close_time TIME NOT NULL,
  PRIMARY KEY (store_id, weekday),
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS store_blackouts (
  id         INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  store_id   INT UNSIGNED NOT NULL,
  date       DATE NOT NULL,
  reason     VARCHAR(190) NULL,
  UNIQUE KEY uq_blackout (store_id, date),
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS packages (
  id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  store_id        INT UNSIGNED NOT NULL,
  name            VARCHAR(150) NOT NULL,
  description     TEXT NULL,
  price_cents     INT UNSIGNED NOT NULL,
  deposit_cents   INT UNSIGNED NOT NULL DEFAULT 0,
  included_guests SMALLINT UNSIGNED NOT NULL DEFAULT 10,
  extra_guest_cents INT UNSIGNED NOT NULL DEFAULT 0,
  max_guests      SMALLINT UNSIGNED NOT NULL DEFAULT 30,
  is_active       TINYINT(1) NOT NULL DEFAULT 1,
  sort_order      SMALLINT NOT NULL DEFAULT 0,
  deleted_at      DATETIME NULL,  -- set when a package that has bookings is deleted (kept for history)
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Calendar busy blocks pulled from the store's Google Calendar (events NOT created by us)
CREATE TABLE IF NOT EXISTS calendar_busy (
  id        BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  store_id  INT UNSIGNED NOT NULL,
  date      DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time   TIME NOT NULL,
  KEY idx_busy (store_id, date),
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS users (
  id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  email         VARCHAR(190) NOT NULL UNIQUE,
  name          VARCHAR(150) NOT NULL,
  password_hash VARCHAR(100) NOT NULL,
  -- corporate_admin = Zawadie super admin; viewer = sees every store's figures, can't change anything
  role          ENUM('corporate_admin','store_user','viewer') NOT NULL DEFAULT 'store_user',
  is_active     TINYINT(1) NOT NULL DEFAULT 1,
  must_change_password TINYINT(1) NOT NULL DEFAULT 0, -- set while they still have a temporary password
  last_login_at DATETIME NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One-time password reset links (only a SHA-256 hash of the token is stored).
CREATE TABLE IF NOT EXISTS password_resets (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     INT UNSIGNED NOT NULL,
  token_hash  CHAR(64) NOT NULL UNIQUE,
  expires_at  DATETIME NOT NULL,
  used_at     DATETIME NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_reset_user (user_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS user_stores (
  user_id  INT UNSIGNED NOT NULL,
  store_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, store_id),
  FOREIGN KEY (user_id)  REFERENCES users(id)  ON DELETE CASCADE,
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- People whose details we collect (organizer at booking, guest households at RSVP).
-- This is the record that gets matched / synced to OneShop.
CREATE TABLE IF NOT EXISTS contacts (
  id                   BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  store_id             INT UNSIGNED NOT NULL,
  booking_id           BIGINT UNSIGNED NULL,
  role                 ENUM('organizer','guest') NOT NULL,
  name                 VARCHAR(150) NOT NULL,
  email                VARCHAR(190) NULL,
  phone                VARCHAR(40)  NULL,
  birthday             DATE NULL,           -- the parent's own birthday (asked of party organizers)
  rewards_opt_in       TINYINT(1) NOT NULL DEFAULT 0,
  marketing_opt_in     TINYINT(1) NOT NULL DEFAULT 0,
  oneshop_customer_id  VARCHAR(100) NULL,
  oneshop_status       ENUM('not_eligible','pending','synced','failed') NOT NULL DEFAULT 'not_eligible',
  oneshop_synced_at    DATETIME NULL,
  oneshop_error        VARCHAR(500) NULL,
  oneshop_attempts     SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_contacts_booking (booking_id),
  KEY idx_contacts_oneshop (oneshop_status),
  KEY idx_contacts_email (email),
  FOREIGN KEY (store_id) REFERENCES stores(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Evidence of consent: who agreed to what, when, and which notice version they saw.
CREATE TABLE IF NOT EXISTS consents (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  contact_id     BIGINT UNSIGNED NOT NULL,
  consent_type   ENUM('rewards','marketing','sms') NOT NULL,
  granted        TINYINT(1) NOT NULL,
  notice_version VARCHAR(40) NOT NULL,
  notice_text    TEXT NOT NULL,
  ip_address     VARCHAR(64) NULL,
  user_agent     VARCHAR(255) NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_consent_contact (contact_id),
  FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS bookings (
  id                  BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  reference           VARCHAR(16) NOT NULL UNIQUE,
  store_id            INT UNSIGNED NOT NULL,
  package_id          INT UNSIGNED NOT NULL,
  party_date          DATE NOT NULL,
  start_time          TIME NOT NULL,
  end_time            TIME NOT NULL,       -- includes the party, not the buffer
  status              ENUM('hold','pending_payment','confirmed','cancelled','expired','completed') NOT NULL DEFAULT 'hold',
  hold_expires_at     DATETIME NULL,
  organizer_contact_id BIGINT UNSIGNED NULL,
  child_name          VARCHAR(100) NOT NULL,
  child_age           TINYINT UNSIGNED NULL,
  expected_guests     SMALLINT UNSIGNED NOT NULL DEFAULT 10,
  notes               TEXT NULL,
  staff_notes         TEXT NULL,
  total_cents         INT UNSIGNED NOT NULL,
  due_now_cents       INT UNSIGNED NOT NULL,
  paid_cents          INT UNSIGNED NOT NULL DEFAULT 0,
  payment_status      ENUM('unpaid','pending','deposit_paid','paid','failed','refunded','partially_refunded') NOT NULL DEFAULT 'unpaid',
  manage_token        CHAR(43) NOT NULL UNIQUE,  -- organizer's secret link (no login)
  share_token         CHAR(43) NULL UNIQUE,      -- party RSVP link the organizer can share with any guest
  rsvp_deadline       DATE NULL,
  notify_channel      ENUM('email','sms','both','none') NOT NULL DEFAULT 'both', -- organizer's RSVP alerts
  reminder_sent_at    DATETIME NULL,
  thankyou_sent_at    DATETIME NULL,
  attended_count      SMALLINT UNSIGNED NULL,
  gcal_event_id       VARCHAR(255) NULL,
  source              ENUM('online','staff') NOT NULL DEFAULT 'online',
  created_by_user_id  INT UNSIGNED NULL,
  confirmed_at        DATETIME NULL,
  cancelled_at        DATETIME NULL,
  created_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_bookings_slot (store_id, party_date, status),
  KEY idx_bookings_hold (status, hold_expires_at),
  FOREIGN KEY (store_id)   REFERENCES stores(id),
  FOREIGN KEY (package_id) REFERENCES packages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS payments (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  booking_id         BIGINT UNSIGNED NOT NULL,
  provider           VARCHAR(30) NOT NULL,             -- stripe | mock (older rows may say in_store)
  provider_ref       VARCHAR(255) NULL,                -- checkout session id
  provider_payment_id VARCHAR(255) NULL,               -- payment intent id
  stripe_account_id  VARCHAR(255) NULL,                -- the store's connected account the money went to
  amount_cents       INT UNSIGNED NOT NULL,
  refunded_cents     INT UNSIGNED NOT NULL DEFAULT 0,
  status             ENUM('pending','succeeded','failed','refunded','partially_refunded','expired') NOT NULL DEFAULT 'pending',
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_provider_ref (provider, provider_ref),
  FOREIGN KEY (booking_id) REFERENCES bookings(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Every inbound webhook is recorded once (idempotency) before processing.
CREATE TABLE IF NOT EXISTS webhook_events (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  provider     VARCHAR(30) NOT NULL,
  event_id     VARCHAR(255) NOT NULL,
  event_type   VARCHAR(100) NOT NULL,
  payload      MEDIUMTEXT NOT NULL,
  processed_at DATETIME NULL,
  error        VARCHAR(500) NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_webhook (provider, event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS guests (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  booking_id    BIGINT UNSIGNED NOT NULL,
  child_name    VARCHAR(100) NOT NULL,     -- the invited kid (first name)
  parent_name   VARCHAR(150) NULL,         -- the guest's parent (the shopper we want to track)
  email         VARCHAR(190) NULL,
  phone         VARCHAR(40)  NULL,
  invite_token  CHAR(43) NOT NULL UNIQUE,  -- unique, unguessable RSVP link
  status        ENUM('not_sent','invited','accepted','declined') NOT NULL DEFAULT 'not_sent',
  kids_count    TINYINT UNSIGNED NOT NULL DEFAULT 1,
  adults_count  TINYINT UNSIGNED NOT NULL DEFAULT 0,
  contact_id    BIGINT UNSIGNED NULL,
  invited_at    DATETIME NULL,
  visited_at    DATETIME NULL,
  responded_at  DATETIME NULL,
  attended      TINYINT(1) NULL,
  via_link      TINYINT(1) NOT NULL DEFAULT 0, -- added themselves through the party RSVP link
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_guests_booking (booking_id),
  FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Outbound email / SMS log with delivery status.
CREATE TABLE IF NOT EXISTS messages (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  booking_id    BIGINT UNSIGNED NULL,
  guest_id      BIGINT UNSIGNED NULL,
  channel       ENUM('email','sms') NOT NULL,
  purpose       VARCHAR(50) NOT NULL,      -- confirmation | invite | rsvp_notice | reminder | thank_you | party_moved | party_cancelled | staff_alert | test
  recipient     VARCHAR(190) NOT NULL,
  subject       VARCHAR(255) NULL,
  body          TEXT NOT NULL,
  status        ENUM('queued','sent','delivered','failed','logged') NOT NULL DEFAULT 'queued',
  provider_id   VARCHAR(255) NULL,
  error         VARCHAR(500) NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at       DATETIME NULL,
  KEY idx_messages_booking (booking_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Durable work queue processed by the request (best effort) and by hPanel cron (guaranteed).
CREATE TABLE IF NOT EXISTS jobs (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  type         VARCHAR(50) NOT NULL,
  payload      JSON NOT NULL,
  status       ENUM('pending','running','done','failed') NOT NULL DEFAULT 'pending',
  attempts     SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  run_after    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_at    DATETIME NULL,
  last_error   VARCHAR(1000) NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at  DATETIME NULL,
  KEY idx_jobs_pick (status, run_after)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Purchases pulled from OneShop for matched contacts.
CREATE TABLE IF NOT EXISTS oneshop_transactions (
  id                   BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  oneshop_txn_id       VARCHAR(100) NOT NULL UNIQUE,   -- dedupe
  oneshop_customer_id  VARCHAR(100) NOT NULL,
  store_ref            VARCHAR(100) NULL,
  txn_at               DATETIME NOT NULL,
  amount_cents         INT NOT NULL,                   -- negative for returns/refunds
  txn_type             ENUM('sale','return','void') NOT NULL DEFAULT 'sale',
  raw                  JSON NULL,
  imported_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_txn_customer (oneshop_customer_id, txn_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sync_state (
  name        VARCHAR(80) PRIMARY KEY,
  value       VARCHAR(255) NOT NULL,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     INT UNSIGNED NULL,
  actor       VARCHAR(80) NOT NULL,     -- user:<id> | organizer | guest | system | webhook
  action      VARCHAR(80) NOT NULL,
  entity      VARCHAR(40) NOT NULL,
  entity_id   VARCHAR(40) NULL,
  details     JSON NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_audit_entity (entity, entity_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
