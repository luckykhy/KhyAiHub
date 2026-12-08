const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const OAuthAuthorizationCode = sequelize.define('OAuthAuthorizationCode', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
  },
  codeHash: {
    type: DataTypes.STRING(64),
    allowNull: false,
    unique: true,
    field: 'code_hash',
  },
  clientId: {
    type: DataTypes.STRING(120),
    allowNull: false,
    field: 'client_id',
  },
  userId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'user_id',
  },
  redirectUri: {
    type: DataTypes.STRING(1000),
    allowNull: false,
    field: 'redirect_uri',
  },
  scope: {
    type: DataTypes.STRING(500),
    defaultValue: 'openid profile',
  },
  codeChallenge: {
    type: DataTypes.STRING(200),
    allowNull: false,
    field: 'code_challenge',
  },
  codeChallengeMethod: {
    type: DataTypes.STRING(16),
    allowNull: false,
    defaultValue: 'S256',
    field: 'code_challenge_method',
  },
  expiresAt: {
    type: DataTypes.DATE,
    allowNull: false,
    field: 'expires_at',
  },
  usedAt: {
    type: DataTypes.DATE,
    allowNull: true,
    field: 'used_at',
  },
}, {
  tableName: 'oauth_authorization_codes',
  timestamps: true,
  indexes: [
    { fields: ['client_id'] },
    { fields: ['user_id'] },
  ],
});

module.exports = OAuthAuthorizationCode;
