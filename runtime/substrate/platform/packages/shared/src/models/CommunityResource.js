const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const CommunityResource = sequelize.define('CommunityResource', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
  },
  appId: {
    type: DataTypes.STRING(120),
    allowNull: false,
    field: 'app_id',
  },
  ownerId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'owner_id',
  },
  title: {
    type: DataTypes.STRING(160),
    allowNull: false,
  },
  description: {
    type: DataTypes.TEXT,
    defaultValue: '',
  },
  visibility: {
    type: DataTypes.ENUM('private', 'shared', 'public'),
    allowNull: false,
    defaultValue: 'private',
  },
  payload: {
    type: DataTypes.JSON,
    allowNull: false,
    defaultValue: {},
  },
  tags: {
    type: DataTypes.JSON,
    allowNull: false,
    defaultValue: [],
  },
}, {
  tableName: 'community_resources',
  timestamps: true,
  indexes: [
    { fields: ['app_id'] },
    { fields: ['owner_id'] },
    { fields: ['visibility'] },
  ],
});

module.exports = CommunityResource;
