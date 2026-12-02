'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

/**
 * Family ciphertext vault. Only the recovery-code verifier is persisted; the
 * plaintext recovery code is returned once at creation/rotation time.
 */
const FamilyVault = sequelize.define('FamilyVault', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  name: {
    type: DataTypes.STRING(120),
    allowNull: false,
  },
  ownerUserId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'owner_user_id',
  },
  timezone: {
    type: DataTypes.STRING(64),
    allowNull: false,
    defaultValue: 'UTC',
  },
  timezoneVersion: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 1,
    field: 'timezone_version',
  },
  changeRevision: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
    field: 'change_revision',
  },
  recoveryCodeVerifier: {
    type: DataTypes.STRING(64),
    allowNull: true,
    field: 'recovery_code_verifier',
  },
  wrap: {
    type: DataTypes.JSON,
    allowNull: true,
  },
}, {
  tableName: 'family_vaults',
  timestamps: true,
  indexes: [
    { fields: ['owner_user_id'] },
  ],
});

module.exports = FamilyVault;
