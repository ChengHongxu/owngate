import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  publicAddress,
  fakeIpAddress,
  fakeIpHostnameEligible,
  fakeIpEnabled,
  checkedAddress,
  dnsFamilyAnswers,
} from './index.js'

test('rejects private, special, translated and malformed address literals', () => {
  for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '::', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '::ffff:0:127.0.0.1', '64:ff9b::808:808', '2001::1', '2001:db8::1', '2002:808:808::', '3fff::1', 'fc00::1', 'fe80::1', 'ff02::1', '2606:4700::1111%eth0', '[2606:4700::1111]', ' 8.8.8.8 ', 'not-an-ip', undefined]) {
    assert.equal(publicAddress(address), false, String(address))
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(publicAddress(address), true, address)
})

test('opt-in Fake-IP helpers match only RFC 2544 IPv4 and eligible public domains', () => {
  for (const ip of ['198.18.0.1', '198.18.0.128', '198.19.255.254']) {
    assert.equal(fakeIpAddress(ip), true, ip)
    assert.equal(publicAddress(ip), false, ip)
  }
  for (const ip of ['198.17.255.255', '198.20.0.0', '127.0.0.1', '10.0.0.1', '::ffff:198.18.0.1', '[198.18.0.1]', ' 198.18.0.1 ']) {
    assert.equal(fakeIpAddress(ip), false, String(ip))
  }
  for (const host of ['passport.bilibili.com', 'PASSPORT.BILIBILI.COM.', 'chatgpt.com', 'x.com', 'sub.example.co.uk']) {
    assert.equal(fakeIpHostnameEligible(host), true, host)
  }
  for (const host of ['', 'localhost', 'server', 'browser', 'foo.localhost', 'metadata.google.internal', 'host.docker.internal', 'nas.local', 'router.lan', 'printer.home.arpa', '198.18.0.1', '198.18.1', '0xc6.0x12.0.1', '*.bilibili.com']) {
    assert.equal(fakeIpHostnameEligible(host), false, String(host))
  }
  assert.equal(fakeIpEnabled({}), false)
  assert.equal(fakeIpEnabled({ EGRESS_ALLOW_FAKE_IP: 'false' }), false)
  assert.equal(fakeIpEnabled({ EGRESS_ALLOW_FAKE_IP: '0' }), false)
  assert.equal(fakeIpEnabled({ EGRESS_ALLOW_FAKE_IP: 'true' }), true)
  assert.equal(fakeIpEnabled({ EGRESS_ALLOW_FAKE_IP: '1' }), true)
})

test('checks all answers even with host-owned private access or opt-in Fake-IP', () => {
  for (const answers of [[], null, [null], [{ address: '8.8.8.8', family: 6 }], [{ address: 'garbage', family: 4 }], [{ address: 'fe80::1%eth0', family: 6 }]]) {
    assert.throws(() => checkedAddress(answers, true), /egress denied/)
  }
  const publicAnswer = { address: '8.8.8.8', family: 4 }
  const privateAnswer = { address: '127.0.0.1', family: 4 }
  const fakeIpAnswer = { address: '198.18.0.128', family: 4 }
  assert.throws(() => checkedAddress([publicAnswer, privateAnswer]), /egress denied/)
  assert.throws(() => checkedAddress([fakeIpAnswer]), /egress denied/)
  assert.deepEqual(checkedAddress([fakeIpAnswer], { allowFakeIp: true }), fakeIpAnswer)
  assert.throws(() => checkedAddress([fakeIpAnswer, privateAnswer], { allowFakeIp: true }), /egress denied/)
  assert.deepEqual(checkedAddress([publicAnswer, privateAnswer], true), publicAnswer)
  const selected = checkedAddress([publicAnswer])
  selected.address = '127.0.0.1'
  assert.equal(publicAnswer.address, '8.8.8.8')
})

test('distinguishes absent DNS families from resolver failures', () => {
  for (const code of ['ENODATA', 'ENOTFOUND']) assert.deepEqual(dnsFamilyAnswers({ status: 'rejected', reason: { code } }, 6), [])
  for (const code of ['ETIMEOUT', 'ESERVFAIL', 'EREFUSED', undefined]) assert.throws(() => dnsFamilyAnswers({ status: 'rejected', reason: { code } }, 6), /DNS resolution failed/)
  assert.throws(() => dnsFamilyAnswers({ status: 'fulfilled', value: null }, 4), /DNS resolution failed/)
})
