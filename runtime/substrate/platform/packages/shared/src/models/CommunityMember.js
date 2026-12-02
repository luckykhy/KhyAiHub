const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const CommunityMember = sequelize.define('CommunityMember', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
  },
  resourceId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'resource_id',
  },
  userId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'user_id',
  },
  role: {
    type: DataTypes.ENUM('owner', 'editor', 'viewer'),
    allowNull: false,
    defaultValue: 'viewer',
  },
}, {
  tableName: 'community_members',
  timestamps: true,
  indexes: [
    { unique: true, fields: ['resource_id', 'user_id'], name: 'unique_community_member' },
    { fields: ['user_id'] },
  ],
});

module.exports = CommunityMember;
