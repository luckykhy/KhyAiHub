'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const FamilyVaultRecord = sequelize.define('FamilyVaultRecord', {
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
  recordId: {
    type: DataTypes.STRING(160),
    allowNull: false,
    field: 'record_id',
  },
  kind: {
    type: DataTypes.STRING(80),
    allowNull: false,
    defaultValue: 'default',
  },
  ciphertext: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  nonce: {
    type: DataTypes.STRING(256),
    allowNull: true,
  },
  authTag: {
    type: DataTypes.STRING(256),
    allowNull: true,
    field: 'auth_tag',
  },
  algorithm: {
    type: DataTypes.STRING(64),
    allowNull: true,
  },
  metadata: {
    type: DataTypes.JSON,
    allowNull: true,
  },
  revision: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 1,
  },
  changeRevision: {
    type: DataTypes.BIGINT,
    allowNull: false,
    field: 'change_revision',
  },
  deleted: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  createdByUserId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'created_by_user_id',
  },
  updatedByUserId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    field: 'updated_by_user_id',
  },
  lastDeviceId: {
    type: DataTypes.UUID,
    allowNull: true,
    field: 'last_device_id',
  },
}, {
  tableName: 'family_vault_records',
  timestamps: true,
  indexes: [
    { unique: true, fields: ['family_id', 'kind', 'record_id'], name: 'family_vault_records_family_record_unique' },
    { fields: ['family_id', 'updated_at'] },
  ],
});

module.exports = FamilyVaultRecord;
