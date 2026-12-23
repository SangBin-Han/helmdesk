'use strict';
// Gmail 연결 (AP-37). claude.ai 커넥터로 읽는다. 인박스 수집 세션이 읽고, 서버는 직접 부르지 않는다.
module.exports = { id: 'gmail', kind: 'mail', name: 'Gmail', inbox: [{ id: 'gmail', name: 'Gmail' }] };
