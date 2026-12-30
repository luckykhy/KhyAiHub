'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const FamilyProfileDailyUsage = sequelize.define('FamilyProfileDailyUsage', {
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
  eventCount: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
    field: 'event_count',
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
    defaultValue: 0,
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
    allowNull: false,
    defaultValue: 0,
    field: 'cost_micro_usd',
  },
  costState: {
    type: DataTypes.STRING(24),
    allowNull: false,
    defaultValue: 'unknown',
    field: 'cost_state',
  },
}, {
  tableName: 'family_profile_daily_usage',
  timestamps: true,
  indexes: [
    {
      unique: true,
      fields: ['family_id', 'profile_id', 'day_key', 'timezone_version'],
      name: 'family_profile_daily_usage_unique',
    },
    { fields: ['family_id', 'day_key'] },
  ],
});

module.exports = FamilyProfileDailyUsage;
