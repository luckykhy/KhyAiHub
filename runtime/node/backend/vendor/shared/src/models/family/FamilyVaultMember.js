'use strict';

const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const FamilyVaultMember = sequelize.define('FamilyVaultMember', {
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
  role: {
    type: DataTypes.ENUM('owner', 'member'),
    allowNull: false,
    defaultValue: 'member',
  },
  status: {
    type: DataTypes.ENUM('active', 'revoked'),
    allowNull: false,
    defaultValue: 'active',
  },
  joinedAt: {
    type: DataTypes.DATE,
    allowNull: false,
    defaultValue: DataTypes.NOW,
    field: 'joined_at',
  },
  revokedAt: {
    type: DataTypes.DATE,
    allowNull: true,
    field: 'revoked_at',
  },
}, {
  tableName: 'family_vault_members',
  timestamps: true,
  indexes: [
    { unique: true, fields: ['family_id', 'user_id'], name: 'family_vault_members_family_user_unique' },
    { fields: ['user_id', 'status'] },
  ],
});

module.exports = FamilyVaultMember;
