const { DataTypes, Op } = require('sequelize');

const { sequelize } = require('../config/database');

const UserAuthState = sequelize.define(
  'UserAuthState',
  {
    userId: {
      type: DataTypes.INTEGER,
      primaryKey: true,
      allowNull: false,
      field: 'user_id',
    },
    tokenInvalidBefore: {
      type: DataTypes.DATE,
      allowNull: true,
      field: 'token_invalid_before',
    },
    lastPasswordChangedAt: {
      type: DataTypes.DATE,
      allowNull: true,
      field: 'last_password_changed_at',
    },
    lastInvalidationReason: {
      type: DataTypes.STRING(120),
      allowNull: true,
      field: 'last_invalidation_reason',
    },
    stepxPhone: {
      type: DataTypes.STRING(32),
      allowNull: true,
      field: 'stepx_phone',
    },
    stepxSubject: {
      type: DataTypes.STRING(160),
      allowNull: true,
      field: 'stepx_subject',
    },
    stepxBoundAt: {
      type: DataTypes.DATE,
      allowNull: true,
      field: 'stepx_bound_at',
    },
  },
  {
    tableName: 'user_auth_states',
    timestamps: true,
    indexes: [
      { fields: ['token_invalid_before'] },
      {
        name: 'user_auth_states_stepx_phone_unique',
        unique: true,
        fields: ['stepx_phone'],
        where: { stepx_phone: { [Op.ne]: null } },
      },
      {
        name: 'user_auth_states_stepx_subject_unique',
        unique: true,
        fields: ['stepx_subject'],
        where: { stepx_subject: { [Op.ne]: null } },
      },
    ],
  }
);

module.exports = UserAuthState;
