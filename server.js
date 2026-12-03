
const express = require("express");
const path = require("path");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 10000;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL não configurada.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

const txCode = prefix => `${prefix}-${crypto.randomUUID()}`;
const money = value => Math.round(Number(value) * 100) / 100;

function pick(body, names) {
  for (const name of names) {
    const value = body?.[name];
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return String(value).trim();
    }
  }
  return "";
}

// =============================
// BANCO DE DADOS
// =============================

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(20) UNIQUE NOT NULL,
      display_name VARCHAR(80) NOT NULL,
      password_hash TEXT NOT NULL,
      balance NUMERIC(14,2) NOT NULL DEFAULT 0,
      pix_key VARCHAR(120) UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type VARCHAR(30) NOT NULL,
      amount NUMERIC(14,2) NOT NULL,
      description VARCHAR(160) NOT NULL,
      counterparty VARCHAR(120),
      tx_code VARCHAR(120) UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message VARCHAR(240) NOT NULL,
      read BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Corrige a restrição antiga que bloqueava o Pix.
  await pool.query(`
    ALTER TABLE transactions
    DROP CONSTRAINT IF EXISTS transactions_type_check
  `);

  await pool.query(`
    ALTER TABLE transactions
    ADD CONSTRAINT transactions_type_check
    CHECK (type IN ('deposit', 'pix_sent', 'pix_received'))
  `);

  await seed("bruno", "Bruno", "Bruno*1902", 1250, "bruno@fictibank");
  await seed("irmao", "Irmão", "4321", 650, "irmao@fictibank");
}

async function seed(username, name, password, balance, pixKey) {
  const existing = await pool.query(
    "SELECT id FROM users WHERE username=$1 OR pix_key=$2 LIMIT 1",
    [username, pixKey]
  );

  if (existing.rowCount) return;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `INSERT INTO users
       (username, display_name, password_hash, balance, pix_key)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [username, name, await bcrypt.hash(password, 10), balance, pixKey]
    );

    if (Number(balance) > 0) {
      await client.query(
        `INSERT INTO transactions
         (user_id,type,amount,description,counterparty,tx_code)
         VALUES ($1,'deposit',$2,'Saldo inicial','FictiBank',$3)`,
        [result.rows[0].id, balance, txCode("INIT")]
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// =============================
// TESTE DO SERVIDOR
// =============================

app.get("/api/ping", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, message: "FictiBank online!" });
  } catch (error) {
    console.error("PING:", error);
    res.status(500).json({ error: "Banco indisponível." });
  }
});

// =============================
// CADASTRO
// =============================

app.post("/api/register", async (req, res) => {
  try {
    const username = pick(req.body, ["username", "user", "usuario"]);
    const password = pick(req.body, ["password", "pass", "senha"]);
    const displayName = pick(req.body, [
      "displayName", "display_name", "name", "nome"
    ]);

    if (!username || !password || !displayName) {
      return res.status(400).json({ error: "Preencha usuário, senha e nome." });
    }

    const user = username.toLowerCase();

    if (!/^[a-z0-9._-]{3,20}$/.test(user)) {
      return res.status(400).json({ error: "Usuário inválido." });
    }

    if (password.length < 4) {
      return res.status(400).json({ error: "A senha precisa ter pelo menos 4 caracteres." });
    }

    if (displayName.length < 2) {
      return res.status(400).json({ error: "Digite um nome válido." });
    }

    const result = await pool.query(
      `INSERT INTO users
       (username,display_name,password_hash,balance,pix_key)
       VALUES ($1,$2,$3,0,$4)
       RETURNING id,username,display_name,balance,pix_key`,
      [
        user,
        displayName,
        await bcrypt.hash(password, 10),
        `${user}@fictibank`
      ]
    );

    res.status(201).json({ ok: true, user: result.rows[0] });
  } catch (error) {
    console.error("REGISTER:", error);

    if (error.code === "23505") {
      return res.status(409).json({ error: "Esse usuário ou chave Pix já existe." });
    }

    res.status(500).json({ error: "Não foi possível criar a conta." });
  }
});

// =============================
// LOGIN
// =============================

app.post("/api/login", async (req, res) => {
  try {
    const username = pick(req.body, ["username", "user", "usuario"]).toLowerCase();
    const password = pick(req.body, ["password", "pass", "senha"]);

    const result = await pool.query(
      `SELECT id,username,display_name,balance,pix_key,password_hash
       FROM users WHERE username=$1`,
      [username]
    );

    if (!result.rowCount) {
      return res.status(401).json({ error: "Usuário ou senha incorretos." });
    }

    const user = result.rows[0];

    if (!(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Usuário ou senha incorretos." });
    }

    delete user.password_hash;
    res.json({ ok: true, user });
  } catch (error) {
    console.error("LOGIN:", error);
    res.status(500).json({ error: "Não foi possível fazer login." });
  }
});

// =============================
// CONTA / EXTRATO / NOTIFICAÇÕES
// =============================

app.get("/api/account/:id", async (req, res) => {
  try {
    const user = await pool.query(
      `SELECT id,username,display_name,balance,pix_key,created_at
       FROM users WHERE id=$1`,
      [req.params.id]
    );

    if (!user.rowCount) {
      return res.status(404).json({ error: "Conta não encontrada." });
    }

    const transactions = await pool.query(
      `SELECT id,type,amount,description,counterparty,tx_code,created_at
       FROM transactions WHERE user_id=$1
       ORDER BY created_at DESC,id DESC LIMIT 100`,
      [req.params.id]
    );

    const notifications = await pool.query(
      `SELECT id,message,read,created_at
       FROM notifications WHERE user_id=$1
       ORDER BY created_at DESC LIMIT 50`,
      [req.params.id]
    );

    res.json({
      user: user.rows[0],
      transactions: transactions.rows,
      notifications: notifications.rows
    });
  } catch (error) {
    console.error("ACCOUNT:", error);
    res.status(500).json({ error: "Não foi possível carregar a conta." });
  }
});

app.get("/api/users", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id,username,display_name,balance,pix_key
       FROM users ORDER BY display_name`
    );

    res.json({ users: result.rows });
  } catch (error) {
    console.error("USERS:", error);
    res.status(500).json({ error: "Não foi possível listar usuários." });
  }
});

// =============================
// ADICIONAR SALDO FICTÍCIO
// =============================

app.post("/api/add-money", async (req, res) => {
  const client = await pool.connect();

  try {
    const id = Number(pick(req.body, ["userId", "user_id", "id"]));
    const amount = money(pick(req.body, ["amount", "valor"]));

    if (!Number.isInteger(id) || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Valor inválido." });
    }

    await client.query("BEGIN");

    const result = await client.query(
      `UPDATE users SET balance=balance+$1
       WHERE id=$2
       RETURNING id,username,display_name,balance,pix_key`,
      [amount, id]
    );

    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Conta não encontrada." });
    }

    await client.query(
      `INSERT INTO transactions
       (user_id,type,amount,description,counterparty,tx_code)
       VALUES ($1,'deposit',$2,'Dinheiro adicionado','FictiBank',$3)`,
      [id, amount, txCode("DEP")]
    );

    await client.query("COMMIT");
    res.json({ ok: true, user: result.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("ADD MONEY:", error);
    res.status(500).json({ error: "Não foi possível adicionar dinheiro." });
  } finally {
    client.release();
  }
});

// =============================
// ENVIO DE PIX ENTRE CONTAS
// =============================

app.post("/api/pix", async (req, res) => {
  const client = await pool.connect();

  try {
    const senderId = Number(pick(req.body, [
      "senderId", "sender_id", "userId", "user_id", "id"
    ]));

    const key = pick(req.body, [
      "receiverPixKey", "receiver_pix_key", "pixKey", "pix_key",
      "recipientPixKey", "recipient", "key", "chave"
    ]).toLowerCase();

    const amount = money(pick(req.body, ["amount", "valor"]));

    console.log("PIX REQUEST:", { senderId, key, amount });

    if (!Number.isInteger(senderId) || !key || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Dados do Pix inválidos." });
    }

    await client.query("BEGIN");

    const senderResult = await client.query(
      `SELECT id,username,display_name,balance,pix_key
       FROM users WHERE id=$1 FOR UPDATE`,
      [senderId]
    );

    const receiverResult = await client.query(
      `SELECT id,username,display_name,balance,pix_key
       FROM users WHERE pix_key=$1 OR username=$1
       FOR UPDATE`,
      [key]
    );

    if (!senderResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Conta de origem não encontrada." });
    }

    if (!receiverResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Chave Pix não encontrada." });
    }

    const sender = senderResult.rows[0];
    const receiver = receiverResult.rows[0];

    if (sender.id === receiver.id) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Você não pode enviar Pix para a própria conta." });
    }

    if (Number(sender.balance) < amount) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Saldo insuficiente." });
    }

    await client.query(
      "UPDATE users SET balance=balance-$1 WHERE id=$2",
      [amount, sender.id]
    );

    await client.query(
      "UPDATE users SET balance=balance+$1 WHERE id=$2",
      [amount, receiver.id]
    );

    const code = txCode("PIX");

    await client.query(
      `INSERT INTO transactions
       (user_id,type,amount,description,counterparty,tx_code)
       VALUES ($1,'pix_sent',$2,$3,$4,$5)`,
      [
        sender.id,
        -amount,
        `Pix enviado para ${receiver.display_name}`,
        receiver.pix_key,
        code
      ]
    );

    await client.query(
      `INSERT INTO transactions
       (user_id,type,amount,description,counterparty,tx_code)
       VALUES ($1,'pix_received',$2,$3,$4,$5)`,
      [
        receiver.id,
        amount,
        `Pix recebido de ${sender.display_name}`,
        sender.pix_key,
        `${code}-R`
      ]
    );

    await client.query(
      `INSERT INTO notifications (user_id,message)
       VALUES ($1,$2)`,
      [
        receiver.id,
        `Você recebeu um Pix de ${sender.display_name} no valor de R$ ${amount.toFixed(2).replace(".", ",")}.`
      ]
    );

    await client.query("COMMIT");

    const updatedSender = await pool.query(
      `SELECT id,username,display_name,balance,pix_key
       FROM users WHERE id=$1`,
      [sender.id]
    );

    console.log("PIX OK:", code);

    res.json({
      ok: true,
      user: updatedSender.rows[0],
      txCode: code,
      receipt: {
        code,
        amount,
        from: sender.pix_key,
        to: receiver.pix_key,
        receiverName: receiver.display_name,
        createdAt: new Date().toISOString()
      }
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("PIX ERROR:", error);

    if (error.code === "23505") {
      return res.status(409).json({ error: "Código de transação duplicado. Tente novamente." });
    }

    if (error.code === "23514") {
      return res.status(500).json({
        error: "O banco ainda está bloqueando o tipo de transação. Confira a regra transactions_type_check."
      });
    }

    res.status(500).json({ error: "Não foi possível enviar o Pix." });
  } finally {
    client.release();
  }
});

// =============================
// QR CODE FICTÍCIO
// =============================

app.post("/api/pix/qr", async (req, res) => {
  try {
    const QRCode = require("qrcode");
    const key = pick(req.body, ["pixKey", "pix_key", "key", "chave"]).toLowerCase();

    if (!key) {
      return res.status(400).json({ error: "Chave Pix não informada." });
    }

    const qr = await QRCode.toDataURL(`FICTIBANK|PIX|${key}`);
    res.json({ ok: true, pixKey: key, qr });
  } catch (error) {
    console.error("QR:", error);
    res.status(500).json({ error: "Não foi possível gerar o QR Code." });
  }
});

// =============================
// MARCAR NOTIFICAÇÕES COMO LIDAS
// =============================

app.post("/api/notifications/read", async (req, res) => {
  try {
    const id = Number(pick(req.body, ["userId", "user_id", "id"]));

    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: "Usuário inválido." });
    }

    await pool.query(
      "UPDATE notifications SET read=TRUE WHERE user_id=$1",
      [id]
    );

    res.json({ ok: true });
  } catch (error) {
    console.error("NOTIFICATIONS:", error);
    res.status(500).json({ error: "Não foi possível atualizar notificações." });
  }
});

// =============================
// PÁGINA PRINCIPAL - EXPRESS 5
// =============================

app.get(/.*/, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// =============================
// INICIAR
// =============================

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`FictiBank online na porta ${PORT}`);
    });
  })
  .catch(error => {
    console.error("Falha ao iniciar banco:", error);
    process.exit(1);
  });
