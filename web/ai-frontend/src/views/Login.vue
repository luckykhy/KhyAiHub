<template>
  <PublicLayout :branded="false">
    <el-card class="login-card" shadow="always">
      <div class="login-brand">
        <KhyLogo size="md" />
        <div class="login-brand-meta">
          <h2 class="login-title">KHY AI</h2>
          <p class="login-subtitle">管理你的 AI 渠道与用量</p>
        </div>
      </div>

      <el-form class="login-form" :model="form" @submit.prevent="handleLogin">
        <el-form-item label="用户名或邮箱">
          <el-input
            v-model="form.username"
            placeholder="用户名或邮箱"
            prefix-icon="User"
            size="large"
            autocomplete="username"
          />
        </el-form-item>
        <el-form-item label="密码">
          <el-input
            v-model="form.password"
            placeholder="密码"
            prefix-icon="Lock"
            show-password
            size="large"
            type="password"
            autocomplete="current-password"
          >
            <template v-if="caps.passwordReset.mode !== 'none'" #suffix>
              <router-link class="login-forget" to="/forgot-password">忘记密码？</router-link>
            </template>
          </el-input>
        </el-form-item>

        <div v-if="caps.defaultAdminAvailable" class="login-row">
          <el-button
            class="login-fill-btn"
            :loading="filling"
            text
            type="primary"
            @click="fillDefaultAdmin"
          >
            填充默认管理员用户名
          </el-button>
        </div>

        <el-form-item v-if="fillHint" class="login-error-item">
          <el-alert :closable="false" :title="fillHint" type="info">
            <template #icon><KhyIcon kind="user" size="sm" /></template>
          </el-alert>
        </el-form-item>

        <el-form-item v-if="error" class="login-error-item">
          <el-alert :closable="false" :title="error" type="error" />
        </el-form-item>

        <el-button
          class="login-submit"
          :loading="loading"
          native-type="submit"
          size="large"
          type="primary"
        >
          {{ loading ? '正在校验账号' : '登录' }}
        </el-button>
      </el-form>
    </el-card>
  </PublicLayout>
</template>

<script setup>
import { onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PublicLayout from '@/layouts/PublicLayout.vue';
import KhyIcon from '@/components/KhyIcon.vue';
import KhyLogo from '@/components/KhyLogo.vue';
import { useUserStore } from '@/stores/user';
import { getAuthCapabilities, mapLoginError } from '@/api/auth';
import request from '@/api/request';
import { safeRedirectPath } from '@/utils/safeRedirect';

defineOptions({ name: 'Login' });

const router = useRouter();
const route = useRoute();
const userStore = useUserStore();
const loading = ref(false);
const error = ref('');
const fillHint = ref('');
const filling = ref(false);
const form = reactive({ username: '', password: '' });

// Optional login surfaces come from the server, not from this file. The
// default-admin helper and the password-reset link were previously hardcoded
// and always 404'd in a monolith install. The initial value is the conservative
// shape, so nothing optional renders for the first frame — the server cannot
// enable a surface we have not seen it advertise.
const caps = reactive({
  defaultAdminAvailable: false,
  passwordReset: { mode: 'none' },
});

onMounted(async () => {
  const discovered = await getAuthCapabilities();
  caps.defaultAdminAvailable = !!discovered.defaultAdminAvailable;
  caps.passwordReset = discovered.passwordReset || { mode: 'none' };
});

// Fill ONLY the username from the backend (the initial password is generated
// per machine and never exposed via API — it lives in the credentials file).
async function fillDefaultAdmin() {
  filling.value = true;
  try {
    const { data } = await request.get('/api/auth/default-admin');
    const payload = data && typeof data.data === 'object' && data.data ? data.data : data;
    const username = String(payload?.username || '').trim();
    if (username) {
      form.username = username;
      fillHint.value = '已填充默认管理员用户名，密码请查看本机凭据文件';
    } else {
      fillHint.value = '未获取到默认管理员用户名，请检查本机凭据文件';
    }
  } catch {
    fillHint.value = '无法获取默认管理员用户名，请检查后端是否已启动';
  } finally {
    filling.value = false;
  }
}

// Every answer follows the repo's error contract (规则 2.2):
// {问题一句话}：{识别码}，{用户能做的具体动作}. The old versions returned bare
// "登录失败" style strings, which forced the user to guess.
//
// The mapper itself lives in @/api/auth so it is unit-testable without a DOM. It
// reads BOTH the Khy envelope (`data.error.{code,message}`) and the flat fallback
// shape (`data.message`) — the old local copy read only the flat field, so on the
// Khy envelope the server's specific answer never reached the user, which is why
// "账号不存在" used to render as "用户名或密码错误". Branch order inside it is
// load-bearing: AUTH_USER_NOT_FOUND must be tested before the generic 401.
// (definition moved to @/api/auth; this file only calls it.)

async function handleLogin() {
  loading.value = true;
  error.value = '';
  try {
    await userStore.login(form.username, form.password);
    router.push(loginDestination());
  } catch (err) {
    error.value = mapLoginError(err);
  } finally {
    loading.value = false;
  }
}

// The guard sends unauthenticated visitors to /401 with the requested path in
// ?redirect, which forwards it here. Only a same-origin relative path is
// honoured — anything else falls back to the role's home, so a crafted URL
// cannot bounce a fresh session off-site.
function loginDestination() {
  return safeRedirectPath(route.query.redirect, userStore.preferredHome);
}
</script>

<style scoped>
.login-card {
  position: relative;
  z-index: 1;
  width: 430px;
  max-width: 100%;
  border-radius: var(--khy-radius-lg);
  border: 1px solid var(--khy-border);
  background: var(--khy-bg-card-grad);
  box-shadow: var(--khy-shadow-lift);
  animation: login-rise 0.4s ease-out;
}

@keyframes login-rise {
  from {
    opacity: 0;
    transform: translateY(14px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.login-brand {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 26px;
}

.login-brand-meta {
  min-width: 0;
}

.login-title {
  margin: 0;
  color: var(--khy-text-strong);
  font-weight: 700;
  font-size: 20px;
  letter-spacing: 0.3px;
}

.login-subtitle {
  margin: 4px 0 0 0;
  color: var(--khy-text-muted);
  font-size: 13px;
}

.login-form {
  margin-top: 4px;
}

.login-row {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  margin: -6px 0 12px 0;
}

.login-fill-btn {
  padding: 0;
  font-size: 13px;
  color: var(--khy-primary);
}

.login-forget {
  padding: 0;
  font-size: 13px;
  color: var(--khy-primary);
  text-decoration: none;
}

.login-forget:hover {
  color: var(--khy-primary-strong);
  text-decoration: underline;
}

.login-error-item {
  margin-bottom: 12px;
}

.login-submit {
  width: 100%;
  font-weight: 600;
  letter-spacing: 0.3px;
}
</style>
