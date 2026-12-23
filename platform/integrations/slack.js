'use strict';
// Slack 연결 (AP-37). Claude Code 플러그인(plugin:slack:slack)으로 읽는다. 알림 요약도 같은 연결을 쓴다.
module.exports = { id: 'slack', kind: 'chat', name: 'Slack', inbox: [{ id: 'slack', name: 'Slack' }, { id: 'alerts', name: 'Slack 알림 요약' }] };
