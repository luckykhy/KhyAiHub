'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const FamilyVaultDevice = sequelize.define('FamilyVaultDevice', {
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
  userId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'user_id',
  },
  deviceName: {
    type: DataTypes.STRING(120),
    allowNull: false,
    field: 'device_name',
  },
  status: {
    type: DataTypes.ENUM('active', 'revoked'),
    allowNull: false,
    defaultValue: 'active',
  },
  lastSeenAt: {
    type: DataTypes.DATE,
    allowNull: true,
    field: 'last_seen_at',
  },
  locked: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  executorReady: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
    field: 'executor_ready',
  },
  revokedAt: {
    type: DataTypes.DATE,
    allowNull: true,
    field: 'revoked_at',
  },
}, {
  tableName: 'family_vault_devices',
  timestamps: true,
  indexes: [
    { fields: ['family_id', 'user_id', 'status'] },
    { fields: ['family_id', 'status'] },
  ],
});

module.exports = FamilyVaultDevice;
