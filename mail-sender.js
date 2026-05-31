/**
 * QQ 邮箱发送模块 — 将文件作为附件发送到 QQ 邮箱
 *
 * QQ 邮箱 SMTP 配置:
 *   Host: smtp.qq.com
 *   Port: 465 (SSL)
 *
 * 用户需要先在 QQ 邮箱设置中开启 SMTP 服务并获取授权码:
 *   1. 打开 https://mail.qq.com
 *   2. 设置 → 账户 → POP3/SMTP服务 → 开启
 *   3. 获取授权码（不是QQ密码）
 *   4. 将授权码填入下方 SMTP_PASS
 */

const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');

// ========== 配置（需用户填写） ==========
const SMTP_USER = 'godget@foxmail.com';  // 发件人 QQ 邮箱
const SMTP_PASS = 'vzacflzdfzncbbhd';    // QQ 邮箱 SMTP 授权码
const RECIPIENT = 'godget@foxmail.com';  // 收件人 QQ 邮箱

// 验证配置
function isConfigured() {
  return SMTP_PASS.length > 0 && RECIPIENT.length > 0;
}

// 创建 transporter
let transporter = null;
function getTransporter() {
  if (!isConfigured()) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: 'smtp.qq.com',
      port: 465,
      secure: true,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
  }
  return transporter;
}

// 发送文件附件
async function sendFile(filePath, subject, body) {
  if (!isConfigured()) {
    return { success: false, error: '邮件未配置。请设置 SMTP 授权码和收件人邮箱。' };
  }

  const tp = getTransporter();
  if (!tp) return { success: false, error: 'transporter 创建失败' };

  const fileName = path.basename(filePath);
  const sizeStr = fs.statSync(filePath).size > 1024 * 1024
    ? `${(fs.statSync(filePath).size / 1024 / 1024).toFixed(1)}MB`
    : `${(fs.statSync(filePath).size / 1024).toFixed(0)}KB`;

  try {
    const info = await tp.sendMail({
      from: `"Claude Code Bot" <${SMTP_USER}>`,
      to: RECIPIENT,
      subject: subject || `📄 ${fileName}`,
      text: body || `附件: ${fileName} (${sizeStr})\n\n由 Claude Code Bot 自动发送。`,
      attachments: [{ filename: fileName, path: filePath }],
    });
    return { success: true, messageId: info.messageId, size: sizeStr };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// 发送多个文件附件
async function sendFiles(files, subject, body) {
  if (!isConfigured()) {
    return { success: false, error: '邮件未配置' };
  }

  const tp = getTransporter();
  if (!tp) return { success: false, error: 'transporter 创建失败' };

  const attachments = files.map(f => ({ filename: path.basename(f), path: f }));

  try {
    const info = await tp.sendMail({
      from: `"Claude Code Bot" <${SMTP_USER}>`,
      to: RECIPIENT,
      subject: subject || `📄 ${files.length} 个文件`,
      text: body || `附件: ${files.map(f => path.basename(f)).join(', ')}\n\n由 Claude Code Bot 自动发送。`,
      attachments,
    });
    return { success: true, messageId: info.messageId };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

module.exports = { sendFile, sendFiles, isConfigured, SMTP_USER, RECIPIENT, SMTP_PASS };
