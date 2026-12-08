'use strict';

const path = require('path');
const crypto = require('crypto');

const backendRoot = path.resolve(__dirname, '..');
require('dotenv').config({
  path: process.env.KHY_ENV_FILE || path.join(backendRoot, '.env'),
});
// 与 server.js 保持一致：先解析规范数据家，避免直接加载模型时落到 backend/.khy 影子库。
require('../src/utils/dataHome').getDataHome();

const { Op } = require('sequelize');
const { User, UserAuthState, sequelize } = require('../src/models');
const { normalizePhone, phoneLookupValues, maskPhone } = require('../src/services/stepxIdentityService');

async function main() {
  const phones = [...new Set(String(process.env.KHY_STEPX_ADMIN_PHONES || '').split(',').map(normalizePhone).filter(Boolean))];
  if (phones.length !== 1) {
    throw new Error('KHY_STEPX_ADMIN_PHONES 必须且只能配置一个管理员手机号');
  }
  const phone = phones[0];
  if (!/^\+?\d{6,15}$/.test(phone)) throw new Error('管理员手机号格式无效');
  const localPhone = phone.startsWith('+86') ? phone.slice(3) : phone.replace(/^\+/, '');
  const phoneHash = crypto.createHash('sha256').update(phone).digest('hex').slice(0, 20);
  const username = `stepx_${phoneHash}`;
  const email = `${username}@stepx.local`;

  const result = await sequelize.transaction(async (transaction) => {
    let state = await UserAuthState.findOne({
      where: { stepxPhone: { [Op.in]: phoneLookupValues(phone) } },
      transaction,
    });
    let user = state ? await User.findByPk(state.userId, { transaction }) : null;

    if (!user) {
      user = await User.findOne({
        where: {
          [Op.or]: [
            { username },
            { email },
            { username: `stepx_${localPhone}` },
            { email: `stepx_${localPhone}@phone.stepx.local` },
          ],
        },
        transaction,
      });
    }

    if (!user) {
      user = await User.create({
        username,
        email,
        password: crypto.randomBytes(32).toString('hex'),
        role: 'admin',
        membershipTier: 'normal',
        status: 'active',
      }, { transaction });
    } else {
      const patch = { role: 'admin' };
      if (user.username === `stepx_${localPhone}` || user.email === `stepx_${localPhone}@phone.stepx.local`) {
        patch.username = username;
        patch.email = email;
      }
      await user.update(patch, { transaction });
    }

    const [demoted] = await User.update(
      { role: 'user' },
      { where: { role: 'admin', id: { [Op.ne]: user.id } }, transaction }
    );

    if (state) {
      await state.update({
        userId: user.id,
        stepxPhone: phone,
        stepxSubject: `stepx:${localPhone}`,
        stepxBoundAt: state.stepxBoundAt || new Date(),
      }, { transaction });
    } else {
      await UserAuthState.create({
        userId: user.id,
        stepxPhone: phone,
        stepxSubject: `stepx:${localPhone}`,
        stepxBoundAt: new Date(),
      }, { transaction });
    }

    const adminCount = await User.count({ where: { role: 'admin' }, transaction });
    return { demoted, userId: user.id, adminCount };
  });

  if (result.adminCount !== 1) {
    throw new Error(`唯一管理员校验失败，当前管理员数量为 ${result.adminCount}`);
  }
  console.log(`StepX 唯一管理员已设置：${maskPhone(phone)}；其他管理员已降为普通用户 ${result.demoted} 个。`);
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sequelize.close();
  });
