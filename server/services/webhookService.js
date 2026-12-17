import crypto from 'node:crypto';
import { db } from '../db.js';
import { parseBankNotification, matchSuggestedCategory, extractTransferInfo } from '../parser.js';
import { getVietnamTimeParts } from '../utils/time.js';
import { broadcastEvent } from './sse.js';
import { sendSalarySavingsPromptNotification, sendSavingsWithdrawNotification } from '../notifications.js';

// Chuỗi hàng đợi tuần tự hóa để chống race-condition khi MacroDroid bắn 2 webhook đồng thời
let webhookPromiseChain = Promise.resolve();

export function processIncomingWebhook(body = {}) {
  const execution = () => processIncomingWebhookInternal(body);
  const queued = webhookPromiseChain.then(execution, execution);
  webhookPromiseChain = queued.catch(() => {});
  return queued;
}

async function processIncomingWebhookInternal(body = {}) {
  const rawContent = body.content || body.text || body.body || body.message || body.notification || body.not_text || '';
  const rawTitle = body.title || body.not_title || '';
  const rawAppName = body.appName || body.app_name || body.package || body.pkg_name || body.not_app_name || '';
  const { timestamp, source = 'BANK_NOTIFICATION' } = body;

  const content = rawContent || rawTitle;
  if (!content) {
    throw new Error('Nội dung thông báo (content) là bắt buộc');
  }

  const effectiveTitle = rawTitle;

  // 1. Phân tích nội dung qua Parser
  const parsed = parseBankNotification(content, effectiveTitle, rawAppName);

  if (!parsed || parsed.isIgnored) {
    const reason = parsed ? parsed.reason : 'UNRECOGNIZED_NOTIFICATION';
    let reasonDetail = 'Hệ thống tự động lược bỏ (Không tìm thấy biến động số dư)';
    if (reason === 'PROMOTIONAL_NOTIFICATION') {
      reasonDetail = 'Hệ thống tự động lược bỏ: Tin quảng cáo, gói cước, ưu đãi không làm thay đổi số dư';
    } else if (reason === 'NO_TRANSACTION_AMOUNT') {
      reasonDetail = 'Hệ thống tự động lược bỏ: Không tìm thấy số tiền giao dịch hợp lệ';
    }

    try {
      await db.prepare(`
        INSERT INTO notification_logs (id, transaction_id, title, body, actions_payload, status)
        VALUES (?, NULL, ?, ?, ?, 'DISMISSED')
      `).run(
        'log_' + crypto.randomUUID().slice(0, 8),
        effectiveTitle || 'Thông báo tự động lược bỏ',
        content,
        JSON.stringify({
          action_type: 'IGNORED',
          reason,
          action_detail: reasonDetail
        })
      );
    } catch (e) {
      console.error('Lỗi ghi notification_logs khi ignore:', e.message);
    }

    return {
      success: true,
      ignored: true,
      reason,
      launchDecision: 'SKIP',
      recommendedDelaySeconds: 0
    };
  }

  const txId = 'tx_' + crypto.randomUUID().slice(0, 8);

  // 2. Tìm tài khoản tương ứng theo bankCode và danh sách tài khoản hiện có
  const allAccounts = await db.prepare('SELECT id, name, bank_code, account_number, balance FROM accounts').all();
  let account = allAccounts.find(a => a.bank_code === parsed.bankCode);

  if (!account) {
    if (parsed.bankCode === 'AGRI') {
      await db.prepare(`
        INSERT INTO accounts (id, name, bank_code, account_number, balance, currency, icon, color)
        VALUES ('acc_primary', 'Agribank Plus', 'AGRI', '7901205294347', 0, 'VND', 'landmark', '#059669')
      `).run();
      account = { id: 'acc_primary', name: 'Agribank Plus', account_number: '7901205294347', bank_code: 'AGRI' };
    } else if (parsed.bankCode === 'TCB') {
      await db.prepare(`
        INSERT INTO accounts (id, name, bank_code, account_number, balance, currency, icon, color)
        VALUES ('acc_tcb', 'Techcombank', 'TCB', '1912200512', 0, 'VND', 'credit-card', '#dc2626')
      `).run();
      account = { id: 'acc_tcb', name: 'Techcombank', account_number: '1912200512', bank_code: 'TCB' };
    } else if (parsed.bankCode === 'VTM') {
      await db.prepare(`
        INSERT INTO accounts (id, name, bank_code, account_number, balance, currency, icon, color)
        VALUES ('acc_vtm', 'Viettel Money', 'VTM', 'Ví Viettel Money', 0, 'VND', 'smartphone', '#e11d48')
      `).run();
      account = { id: 'acc_vtm', name: 'Viettel Money', account_number: 'Ví Viettel Money', bank_code: 'VTM' };
    } else {
      if (/viettel|vtmoney|viettelpay/i.test(content)) {
        account = allAccounts.find(a => a.bank_code === 'VTM');
      }
      if (!account) {
        account = allAccounts.find(a => a.id !== 'acc_cash') || allAccounts[0];
      }
    }
  }

  const targetAccountId = account?.id || 'acc_primary';

  // 2.1. Chống spam & khử trùng lặp webhook (Anti-Spam / Idempotency Guard trong 90 giây)
  const recentDuplicate = await db.prepare(`
    SELECT id, description, transaction_time 
    FROM transactions 
    WHERE account_id = ? 
      AND amount = ? 
      AND type = ? 
      AND (raw_content = ? OR (datetime(created_at) >= datetime('now', 'localtime', '-90 seconds') AND description = ?))
      AND datetime(created_at) >= datetime('now', 'localtime', '-90 seconds')
    LIMIT 1
  `).get(targetAccountId, parsed.amount, parsed.type, parsed.rawContent, parsed.description);

  if (recentDuplicate) {
    try {
      await db.prepare(`
        INSERT INTO notification_logs (id, transaction_id, title, body, actions_payload, status)
        VALUES (?, ?, ?, ?, ?, 'DISMISSED')
      `).run(
        'log_' + crypto.randomUUID().slice(0, 8),
        recentDuplicate.id,
        effectiveTitle || 'Thông báo trùng lặp',
        content,
        JSON.stringify({
          action_type: 'DUPLICATE',
          reason: 'DUPLICATE_WITHIN_90S',
          action_detail: 'Hệ thống tự động lược bỏ: Chống spam và khử trùng lặp webhook trong 90 giây',
          duplicateTxId: recentDuplicate.id
        })
      );
    } catch (e) {}

    return {
      success: true,
      duplicate: true,
      transactionId: recentDuplicate.id,
      launchDecision: 'SKIP',
      recommendedDelaySeconds: 0,
      message: 'Giao dịch đã được ghi nhận trước đó, bỏ qua để tránh trùng lặp'
    };
  }

  // Chuẩn bị thời gian giao dịch chuẩn theo múi giờ Việt Nam
  const vnTime = getVietnamTimeParts();
  const curDay = vnTime.day;
  const curMonth = vnTime.month;
  const curYear = vnTime.year;
  const curHour = vnTime.hour;
  const curMin = vnTime.minute;

  let txTime = timestamp;
  if (txTime && typeof txTime === 'string') {
    txTime = txTime
      .replace(/\{day_of_month\}|\[day_of_month\]/gi, curDay)
      .replace(/\{day\}|\[day\]/gi, curDay)
      .replace(/\{month\}|\[month\]/gi, curMonth)
      .replace(/\{year\}|\[year\]/gi, curYear)
      .replace(/\{hour\}|\[hour\]/gi, curHour)
      .replace(/\{minute\}|\[minute\]/gi, curMin)
      .replace(/tháng\s+/gi, '')
      .trim();

    if (txTime.includes('{') || txTime.includes('[')) {
      txTime = vnTime.fullStr;
    }
  } else {
    txTime = vnTime.fullStr;
  }

  // 3. Tự động phát hiện & khớp lệnh chuyển tiền nội bộ (Smart Internal Transfer Pairing)
  const oppositeType = parsed.type === 'INCOME' ? 'EXPENSE' : 'INCOME';
  let isInternalTransfer = false;
  let categoryId = null;
  let status = 'PENDING';
  let suggested = null;

  // 3.1. Tìm giao dịch đối ứng đã đến trước đó trong vòng 15 phút
  const partnerTx = await db.prepare(`
    SELECT t.*, a.name as account_name
    FROM transactions t
    LEFT JOIN accounts a ON t.account_id = a.id
    WHERE t.amount = ?
      AND t.type = ?
      AND t.account_id != ?
      AND (t.category_id IS NULL OR t.category_id LIKE 'cat_transfer_%' OR t.status = 'PENDING')
      AND datetime(t.created_at) >= datetime('now', 'localtime', '-15 minutes')
    ORDER BY t.created_at DESC
    LIMIT 1
  `).get(parsed.amount, oppositeType, targetAccountId);

  if (partnerTx) {
    isInternalTransfer = true;
    categoryId = parsed.type === 'INCOME' ? 'cat_transfer_in' : 'cat_transfer_internal';
    status = 'CONFIRMED';

    const partnerAccName = partnerTx.account_name || 'Tài khoản phụ';
    parsed.description = parsed.type === 'EXPENSE'
      ? `Chuyển tiền sang ${partnerAccName}`
      : `Nhận tiền từ ${partnerAccName}`;

    // Tự động CONFIRMED giao dịch đối tác trước đó
    const partnerCatId = partnerTx.type === 'INCOME' ? 'cat_transfer_in' : 'cat_transfer_internal';
    const curAccName = account?.name || 'Tài khoản của bạn';
    const partnerDesc = partnerTx.type === 'EXPENSE'
      ? `Chuyển tiền sang ${curAccName}`
      : `Nhận tiền từ ${curAccName}`;

    await db.prepare(`
      UPDATE transactions
      SET category_id = ?, status = 'CONFIRMED', description = ?, confirmed_at = COALESCE(confirmed_at, datetime('now', 'localtime')), updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(partnerCatId, partnerDesc, partnerTx.id);

    // Đồng bộ trạng thái log thông báo của giao dịch đối ứng sang INTERNAL_TRANSFER thay vì giữ PENDING_CLASSIFY
    try {
      const partnerActionDetail = partnerTx.type === 'EXPENSE'
        ? `Tự động nhận diện: ${partnerDesc} (không tính vào chi tiêu)`
        : `Tự động nhận diện: ${partnerDesc} (không tính vào thu nhập)`;
      const existingPartnerLog = await db.prepare(`
        SELECT id, actions_payload FROM notification_logs
        WHERE transaction_id = ?
        ORDER BY created_at DESC LIMIT 1
      `).get(partnerTx.id);
      if (existingPartnerLog) {
        let prevPayload = {};
        try {
          if (existingPartnerLog.actions_payload) prevPayload = JSON.parse(existingPartnerLog.actions_payload);
        } catch {}
        const updatedPayload = {
          ...prevPayload,
          status: 'CONFIRMED',
          action_type: 'INTERNAL_TRANSFER',
          action_detail: partnerActionDetail,
          category_id: partnerCatId,
          is_internal_transfer: true
        };
        await db.prepare(`
          UPDATE notification_logs
          SET status = 'INTERACTED', actions_payload = ?
          WHERE id = ?
        `).run(JSON.stringify(updatedPayload), existingPartnerLog.id);
      }
    } catch (e) {
      console.warn('Không thể cập nhật log đối ứng nội bộ:', e.message);
    }

    const updatedPartner = await db.prepare(`
      SELECT t.*, c.name as category_name, c.color as category_color, c.icon as category_icon, a.name as account_name
      FROM transactions t
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN accounts a ON t.account_id = a.id
      WHERE t.id = ?
    `).get(partnerTx.id);

    if (updatedPartner) {
      broadcastEvent('TRANSACTION_UPDATED', updatedPartner);
    }
  } else {
    // 3.2. Kiểm tra thông tin chuyển khoản trực tiếp từ nội dung tin nhắn
    const transferInfo = extractTransferInfo(content, parsed.description);
    const contentUpper = content.toUpperCase();

    // Nhận diện chuyển tiền nội bộ dựa trên số tài khoản / tên ngân hàng đích của chính người dùng
    const otherAccounts = allAccounts.filter(a => a.id !== targetAccountId);
    const matchedDestAccount = otherAccounts.find(a => {
      const accNum = a.account_number?.replace(/[^0-9]/g, '');
      const hasAccNum = accNum && accNum.length >= 6 && content.includes(accNum);
      const hasBankCode = a.bank_code && contentUpper.includes(a.bank_code);
      const hasBankName = a.name && contentUpper.includes(a.name.toUpperCase());
      return hasAccNum || (hasBankCode && hasBankName);
    });

    if (matchedDestAccount && (transferInfo.isSenderOwner || contentUpper.includes('VU HA KIEN') || contentUpper.includes('KIEN VU'))) {
      isInternalTransfer = true;
      status = 'CONFIRMED';
      if (parsed.type === 'EXPENSE') {
        categoryId = 'cat_transfer_internal';
        parsed.description = `Chuyển tiền sang ${matchedDestAccount.name}`;
      } else {
        categoryId = 'cat_transfer_in';
        parsed.description = `Nhận tiền từ ${matchedDestAccount.name}`;
      }
    } else if (parsed.type === 'INCOME' && transferInfo.senderName && !transferInfo.isSenderOwner) {
      const sender = transferInfo.senderName;
      const remark = transferInfo.remark;
      parsed.description = remark && remark.length > 3
        ? `${sender}: ${remark}`
        : `Nhận tiền từ ${sender}`;
    }

    if (!isInternalTransfer) {
      const descUpper = (parsed.description || '').toUpperCase();
      const rawUpper = (content || '').toUpperCase();
      const combinedUpper = `${descUpper} ${rawUpper}`;

      const rules = await db.prepare(`
        SELECT r.*, c.type as category_type
        FROM auto_rules r
        LEFT JOIN categories c ON r.category_id = c.id
      `).all();
      suggested = matchSuggestedCategory(combinedUpper, rules, parsed.type);
      if (suggested && suggested.isAutoApply) {
        categoryId = suggested.categoryId;
        status = 'CONFIRMED';
      } else if (suggested) {
        categoryId = suggested.categoryId;
        status = 'PENDING';
      } else {
        status = 'PENDING';
      }
    }
  }

  // 4. Lưu giao dịch vào DB
  await db.prepare(`
    INSERT INTO transactions (id, account_id, category_id, amount, type, description, raw_content, bank_name, status, source, transaction_time, confirmed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    txId,
    targetAccountId,
    categoryId,
    parsed.amount,
    parsed.type,
    parsed.description,
    parsed.rawContent,
    account?.name || parsed.bankName,
    status,
    source,
    txTime,
    status === 'CONFIRMED' ? txTime : null
  );

  // Ghi nhật ký webhook vào notification_logs SAU KHI đã tạo transaction để không phạm Foreign Key
  try {
    let actionType = 'PENDING_CLASSIFY';
    let actionDetail = 'Giao dịch mới đang chờ phân loại danh mục';

    if (isInternalTransfer) {
      actionType = 'INTERNAL_TRANSFER';
      actionDetail = `Tự động nhận diện: ${parsed.description} (không tính vào ${parsed.type === 'EXPENSE' ? 'chi tiêu' : 'thu nhập'})`;
    } else if (categoryId === 'cat_debt_collect') {
      actionType = 'DEBT_COLLECT';
      actionDetail = 'Tự động nhận diện Nhận tiền trả nợ / Thu hồi nợ và đối soát cấn trừ công nợ';
    } else if (categoryId === 'cat_loan') {
      actionType = 'LOAN_RECORD';
      actionDetail = 'Tự động ghi nhận Khoản cho vay / Trả hộ vào Sổ theo dõi công nợ';
    } else if (categoryId === 'cat_debt_repay') {
      actionType = 'DEBT_REPAY';
      actionDetail = 'Tự động ghi nhận Khoản trả nợ và đối soát công nợ';
    } else if (status === 'CONFIRMED' && suggested) {
      actionType = 'RULE_MATCH';
      actionDetail = `Tự động phân loại theo quy tắc từ khóa "${suggested.keyword}"`;
    }

    await db.prepare(`
      INSERT INTO notification_logs (id, transaction_id, title, body, actions_payload, status)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'log_' + crypto.randomUUID().slice(0, 8),
      txId,
      effectiveTitle || parsed.bankName || 'Thông báo ngân hàng',
      content,
      JSON.stringify({
        bankCode: parsed.bankCode,
        amount: parsed.amount,
        type: parsed.type,
        balance: parsed.balance,
        status,
        action_type: actionType,
        action_detail: actionDetail,
        category_id: categoryId,
        is_internal_transfer: isInternalTransfer
      }),
      status === 'CONFIRMED' ? 'INTERACTED' : 'SENT'
    );
  } catch (e) {
    console.error('Lỗi ghi notification_logs:', e.message);
  }

  // 5. Cập nhật số dư tài khoản
  if (parsed.balance !== null && parsed.balance !== undefined && !isNaN(parsed.balance)) {
    await db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(parsed.balance, targetAccountId);
  } else if (parsed.type === 'EXPENSE') {
    await db.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').run(parsed.amount, targetAccountId);
  } else {
    await db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').run(parsed.amount, targetAccountId);
  }

  const updatedAccount = await db.prepare('SELECT * FROM accounts WHERE id = ?').get(targetAccountId);
  if (updatedAccount) {
    broadcastEvent('ACCOUNT_UPDATED', updatedAccount);
  }

  const newTx = await db.prepare(`
    SELECT t.*, c.name as category_name, c.color as category_color, c.icon as category_icon, a.name as account_name
    FROM transactions t
    LEFT JOIN categories c ON t.category_id = c.id
    LEFT JOIN accounts a ON t.account_id = a.id
    WHERE t.id = ?
  `).get(txId);

  // 6. Gửi realtime prompt tới tất cả client
  let quickCategories = [];
  if (status === 'PENDING') {
    quickCategories = await db.prepare(`
      SELECT id, name, icon, color FROM categories 
      WHERE type = ? AND is_quick_action = 1 
      ORDER BY sort_order ASC LIMIT 4
    `).all(parsed.type);

    broadcastEvent('NEW_TRANSACTION_PROMPT', {
      transaction: newTx,
      suggestedCategoryId: suggested?.categoryId || null,
      quickActions: quickCategories
    });
  } else {
    broadcastEvent('TRANSACTION_CREATED', newTx);
  }

  // Đề xuất trích 500k tiết kiệm ngay khi nhận lương
  if (
    !isInternalTransfer &&
    parsed.type === 'INCOME' &&
    suggested?.categoryId === 'cat_savings_withdraw'
  ) {
    sendSavingsWithdrawNotification({
      amount: parsed.amount,
      description: newTx?.description || '',
      accountName: newTx?.account_name || parsed.bankName || ''
    }).catch(() => {});
  } else if (
    !isInternalTransfer &&
    parsed.type === 'INCOME' &&
    (suggested?.categoryId === 'cat_salary' || /(?<![\p{L}\p{M}\p{N}_])(lương|luong|salary)(?![\p{L}\p{M}\p{N}_])/iu.test(rawContent || ''))
  ) {
    sendSalarySavingsPromptNotification({
      amount: parsed.amount,
      description: newTx?.description || '',
      accountName: newTx?.account_name || parsed.bankName || ''
    }).catch(() => {});
  }

  const launchDecision = status === 'PENDING' ? 'WAIT_AND_RECHECK' : 'SKIP';
  const recommendedDelaySeconds = launchDecision === 'WAIT_AND_RECHECK' ? 120 : 0;

  return {
    success: true,
    transactionId: txId,
    isInternalTransfer,
    parsed,
    status,
    launchDecision,
    recommendedDelaySeconds,
    quickActions: quickCategories,
    message: isInternalTransfer
      ? '⚡ Đã tự động khớp lệnh chuyển tiền giữa các tài khoản của bạn'
      : (status === 'PENDING' ? 'Giao dịch đã được lưu và đang chờ bạn phân loại' : 'Đã tự động phân loại')
  };
}

/**
 * Kiểm tra lại sau thời gian chờ (1-2 phút) xem giao dịch có thực sự cần người dùng mở app nhập không.
 * Hỗ trợ:
 *  - Kiểm tra đích danh theo txId (hoặc chuỗi ref dạng "WAIT:tx_xxxx")
 *  - Fallback an toàn nếu biến MacroDroid bị ghi đè khi có thông báo rác xen vào giữa lúc chờ:
 *    tìm các giao dịch PENDING chưa được nhắc (prompted_at IS NULL) đã đủ thời gian chờ minWaitSec.
 */
export async function checkPromptAfterDelay({ ref = '', txId = '', minWaitSec = 90, maxWindowMin = 15 } = {}) {
  const rawRef = String(txId || ref || '').trim();
  const cleaned = rawRef.replace(/^(?:WAIT|SKIP|DUP):/i, '').trim();
  const parsedTxId = /^tx_[a-zA-Z0-9-]+$/i.test(cleaned) ? cleaned : null;

  const safeMinWaitSec = Math.max(0, Math.min(600, Number.isFinite(Number(minWaitSec)) ? Math.floor(Number(minWaitSec)) : 90));
  const safeMaxWindowMin = Math.max(1, Math.min(120, Number.isFinite(Number(maxWindowMin)) ? Math.floor(Number(maxWindowMin)) : 15));

  // 1. Kiểm tra đích danh giao dịch nếu có txId hợp lệ
  if (parsedTxId) {
    const tx = await db.prepare(`
      SELECT id, status, type, amount, description, bank_name, created_at, prompted_at
      FROM transactions
      WHERE id = ?
    `).get(parsedTxId);

    if (tx) {
      if (tx.status === 'PENDING') {
        if (tx.prompted_at) {
          return {
            success: true,
            shouldLaunch: false,
            action: 'SKIP',
            transactionId: tx.id,
            reason: 'ALREADY_PROMPTED'
          };
        }

        const upd = await db.prepare(`
          UPDATE transactions
          SET prompted_at = datetime('now', 'localtime')
          WHERE id = ? AND status = 'PENDING' AND prompted_at IS NULL
        `).run(tx.id);

        if (upd.changes > 0) {
          return {
            success: true,
            shouldLaunch: true,
            action: 'LAUNCH',
            transactionId: tx.id,
            reason: 'PENDING_AFTER_DELAY',
            transaction: {
              id: tx.id,
              type: tx.type,
              amount: tx.amount,
              description: tx.description,
              bank_name: tx.bank_name
            }
          };
        }

        return {
          success: true,
          shouldLaunch: false,
          action: 'SKIP',
          transactionId: tx.id,
          reason: 'STATUS_CHANGED_DURING_CHECK'
        };
      }
      // Nếu tx đích danh đã CONFIRMED (khớp chuyển khoản nội bộ hoặc người dùng đã tự nhập) -> thử kiểm tra thêm fallback các giao dịch PENDING khác đã đủ tuổi chờ (chống case ghi đè biến khi 2 GD sát nhau)
    }
  }

  // 2. Fallback: tìm giao dịch PENDING chưa nhắc đã tồn tại >= safeMinWaitSec trong cửa sổ safeMaxWindowMin phút
  const maturedPendings = await db.prepare(`
    SELECT id, type, amount, description, bank_name, created_at
    FROM transactions
    WHERE status = 'PENDING'
      AND prompted_at IS NULL
      AND datetime(created_at) <= datetime('now', 'localtime', ?)
      AND datetime(created_at) >= datetime('now', 'localtime', ?)
    ORDER BY created_at DESC
    LIMIT 10
  `).all(`-${safeMinWaitSec} seconds`, `-${safeMaxWindowMin} minutes`);

  if (maturedPendings.length > 0) {
    const ids = maturedPendings.map(t => t.id);
    const placeholders = ids.map(() => '?').join(',');
    const upd = await db.prepare(`
      UPDATE transactions
      SET prompted_at = datetime('now', 'localtime')
      WHERE id IN (${placeholders}) AND status = 'PENDING' AND prompted_at IS NULL
    `).run(...ids);

    if (upd.changes > 0) {
      const leadTx = maturedPendings[0];
      return {
        success: true,
        shouldLaunch: true,
        action: 'LAUNCH',
        transactionId: leadTx.id,
        pendingCount: maturedPendings.length,
        reason: 'MATURED_PENDING_AFTER_DELAY',
        transaction: {
          id: leadTx.id,
          type: leadTx.type,
          amount: leadTx.amount,
          description: leadTx.description,
          bank_name: leadTx.bank_name
        }
      };
    }
  }

  return {
    success: true,
    shouldLaunch: false,
    action: 'SKIP',
    transactionId: parsedTxId,
    reason: parsedTxId ? 'RESOLVED_OR_NOT_PENDING' : 'NO_MATURED_PENDING'
  };
}
