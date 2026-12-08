const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const CommunityFavorite = sequelize.define('CommunityFavorite', {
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
}, {
  tableName: 'community_favorites',
  timestamps: true,
  indexes: [
    { unique: true, fields: ['resource_id', 'user_id'], name: 'unique_community_favorite' },
    { fields: ['user_id'] },
  ],
});

module.exports = CommunityFavorite;
