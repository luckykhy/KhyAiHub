'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const FamilyUsageEvent = sequelize.define('FamilyUsageEvent', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  familyId: {
    type: DataTypes.UUID,
    allowNull: false,
    field: 'family_id',
  },
  profileId: {
    type: DataTypes.STRING(160),
    allowNull: false,
    field: 'profile_id',
  },
  eventId: {
    type: DataTypes.STRING(160),
    allowNull: false,
    field: 'event_id',
  },
  occurredAt: {
    type: DataTypes.DATE,
    allowNull: false,
    field: 'occurred_at',
  },
  dayKey: {
    type: DataTypes.STRING(10),
    allowNull: false,
    field: 'day_key',
  },
  timezoneVersion: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'timezone_version',
  },
  provider: {
    type: DataTypes.STRING(120),
    allowNull: false,
    defaultValue: '',
  },
  model: {
    type: DataTypes.STRING(200),
    allowNull: false,
    defaultValue: '',
  },
  inputTokens: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
    field: 'input_tokens',
  },
  outputTokens: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
    field: 'output_tokens',
  },
  cachedInputTokens: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
    field: 'cached_input_tokens',
  },
  cacheWriteTokens: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
    field: 'cache_write_tokens',
  },
  totalTokens: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
    field: 'total_tokens',
  },
  requestCount: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 1,
    field: 'request_count',
  },
  amountMicroUsd: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
    field: 'amount_micro_usd',
  },
  costMicroUsd: {
    type: DataTypes.BIGINT,
    allowNull: true,
    field: 'cost_micro_usd',
  },
  costState: {
    type: DataTypes.STRING(24),
    allowNull: false,
    defaultValue: 'known',
    field: 'cost_state',
  },
  operationId: {
    type: DataTypes.STRING(160),
    allowNull: true,
    field: 'operation_id',
  },
  attemptOrdinal: {
    type: DataTypes.INTEGER,
    allowNull: true,
    field: 'attempt_ordinal',
  },
  keyId: {
    type: DataTypes.STRING(160),
    allowNull: true,
    field: 'key_id',
  },
  adapter: {
    type: DataTypes.STRING(120),
    allowNull: true,
  },
  outcome: {
    type: DataTypes.STRING(120),
    allowNull: true,
  },
  httpStatus: {
    type: DataTypes.INTEGER,
    allowNull: true,
    field: 'http_status',
  },
  failureKind: {
    type: DataTypes.STRING(120),
    allowNull: true,
    field: 'failure_kind',
  },
  retryAfterUntil: {
    type: DataTypes.DATE,
    allowNull: true,
    field: 'retry_after_until',
  },
  payloadHash: {
    type: DataTypes.STRING(64),
    allowNull: false,
    field: 'payload_hash',
  },
}, {
  tableName: 'family_usage_events',
  timestamps: true,
  indexes: [
    {
      unique: true,
      fields: ['family_id', 'profile_id', 'event_id'],
      name: 'family_usage_events_idempotency_unique',
    },
    { fields: ['family_id', 'profile_id', 'day_key'] },
    { fields: ['family_id', 'occurred_at'] },
  ],
});

module.exports = FamilyUsageEvent;
