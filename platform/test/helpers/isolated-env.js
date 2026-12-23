'use strict';
// AP-113: 가짜 홈 폴더로 서버나 자식 프로세스를 띄우는 시험이 쓰는 환경.
// Windows의 os.homedir()는 HOME이 아니라 USERPROFILE을 읽는다. HOME만 바꾸면 자식이 실제 홈 폴더를 읽는다(AP-110).
// config.js는 LOCALAPPDATA로 Orca 기본 경로를 만든다. 그래서 APPDATA와 LOCALAPPDATA도 같은 임시 폴더로 둔다.
// extra의 값은 그대로 두되, 홈 폴더 값 네 개는 항상 dir이 이긴다.
const HOME_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];

function isolatedEnv(dir, extra = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('isolatedEnv: dir must be a non-empty string');
  const env = {};
  // Windows 환경 변수 이름은 대소문자를 가리지 않는다. 다른 표기(예: UserProfile)가 남으면 자식에서 어느 값이 이길지 모른다.
  for (const [key, value] of Object.entries(extra)) if (!HOME_KEYS.includes(key.toUpperCase())) env[key] = value;
  for (const key of HOME_KEYS) env[key] = dir;
  return env;
}

module.exports = { isolatedEnv, HOME_KEYS };
