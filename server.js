const express=require("express");
const path=require("path");
const bcrypt=require("bcryptjs");
const crypto=require("crypto");
const {Pool}=require("pg");

const app=express();
const PORT=process.env.PORT||10000;
if(!process.env.DATABASE_URL){console.error("DATABASE_URL não configurada.");process.exit(1);}
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});
app.use(express.json());
app.use(express.urlencoded({extended:true}));
app.use(express.static(path.join(__dirname,"public")));

const txCode=p=>`${p}-${crypto.randomUUID()}`;
const money=v=>Math.round(Number(v)*100)/100;
function pick(b,names){for(const n of names){const v=b?.[n];if(v!==undefined&&v!==null&&String(v).trim()!=="")return String(v).trim();}return"";}

async function initDb(){
await pool.query(`CREATE TABLE IF NOT EXISTS users(
id SERIAL PRIMARY KEY,username VARCHAR(20) UNIQUE NOT NULL,display_name VARCHAR(80) NOT NULL,
password_hash TEXT NOT NULL,balance NUMERIC(14,2) NOT NULL DEFAULT 0,
pix_key VARCHAR(120) UNIQUE NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS transactions(
id BIGSERIAL PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
type VARCHAR(30) NOT NULL,amount NUMERIC(14,2) NOT NULL,description VARCHAR(160) NOT NULL,
counterparty VARCHAR(120),tx_code VARCHAR(120) UNIQUE NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS notifications(
id BIGSERIAL PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
message VARCHAR(240) NOT NULL,read BOOLEAN NOT NULL DEFAULT FALSE,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());`);
await seed("bruno","Bruno","Bruno*1902",1250,"bruno@fictibank");
await seed("irmao","Irmão","4321",650,"irmao@fictibank");
}
async function seed(username,name,password,balance,pix){
const x=await pool.query("SELECT id FROM users WHERE username=$1 OR pix_key=$2 LIMIT 1",[username,pix]);
if(x.rowCount)return;
const c=await pool.connect();
try{await c.query("BEGIN");
const r=await c.query(`INSERT INTO users(username,display_name,password_hash,balance,pix_key)
VALUES($1,$2,$3,$4,$5) RETURNING id`,[username,name,await bcrypt.hash(password,10),balance,pix]);
if(Number(balance)>0)await c.query(`INSERT INTO transactions
(user_id,type,amount,description,counterparty,tx_code) VALUES($1,'deposit',$2,'Saldo inicial','FictiBank',$3)`,
[r.rows[0].id,balance,txCode("INIT")]);
await c.query("COMMIT")}catch(e){await c.query("ROLLBACK").catch(()=>{});throw e}finally{c.release()}
}

app.get("/api/ping",async(req,res)=>{try{await pool.query("SELECT 1");res.json({ok:true})}catch{res.status(500).json({ok:false,error:"Banco indisponível."})}});

app.post("/api/register",async(req,res)=>{
try{
const username=pick(req.body,["username","user","usuario"]);
const password=pick(req.body,["password","pass","senha"]);
const displayName=pick(req.body,["displayName","display_name","name","nome"]);
if(!username||!password||!displayName)return res.status(400).json({error:"Preencha usuário, senha e nome."});
const u=username.toLowerCase();
if(!/^[a-z0-9._-]{3,20}$/.test(u))return res.status(400).json({error:"Usuário inválido."});
if(password.length<4)return res.status(400).json({error:"A senha precisa ter pelo menos 4 caracteres."});
if(displayName.length<2)return res.status(400).json({error:"Digite um nome válido."});
const r=await pool.query(`INSERT INTO users(username,display_name,password_hash,balance,pix_key)
VALUES($1,$2,$3,0,$4) RETURNING id,username,display_name,balance,pix_key`,
[u,displayName,await bcrypt.hash(password,10),`${u}@fictibank`]);
res.status(201).json({ok:true,user:r.rows[0]});
}catch(e){console.error("REGISTER:",e);if(e.code==="23505")return res.status(409).json({error:"Esse usuário ou chave Pix já existe."});
res.status(500).json({error:"Não foi possível criar a conta."})}});

app.post("/api/login",async(req,res)=>{
try{const u=pick(req.body,["username","user","usuario"]).toLowerCase(),p=pick(req.body,["password","pass","senha"]);
const r=await pool.query(`SELECT id,username,display_name,balance,pix_key,password_hash FROM users WHERE username=$1`,[u]);
if(!r.rowCount)return res.status(401).json({error:"Usuário ou senha incorretos."});
const user=r.rows[0];if(!(await bcrypt.compare(p,user.password_hash)))return res.status(401).json({error:"Usuário ou senha incorretos."});
delete user.password_hash;res.json({ok:true,user})}catch(e){console.error(e);res.status(500).json({error:"Não foi possível fazer login."})}});

app.get("/api/account/:id",async(req,res)=>{
try{const u=await pool.query(`SELECT id,username,display_name,balance,pix_key,created_at FROM users WHERE id=$1`,[req.params.id]);
if(!u.rowCount)return res.status(404).json({error:"Conta não encontrada."});
const t=await pool.query(`SELECT id,type,amount,description,counterparty,tx_code,created_at FROM transactions WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100`,[req.params.id]);
const n=await pool.query(`SELECT id,message,read,created_at FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50`,[req.params.id]);
res.json({user:u.rows[0],transactions:t.rows,notifications:n.rows})}catch(e){console.error(e);res.status(500).json({error:"Não foi possível carregar a conta."})}});

app.get("/api/users",async(req,res)=>{try{const r=await pool.query("SELECT id,username,display_name,balance,pix_key FROM users ORDER BY display_name");res.json({users:r.rows})}catch{res.status(500).json({error:"Não foi possível listar usuários."})}});

app.post("/api/add-money",async(req,res)=>{
const c=await pool.connect();try{const id=Number(pick(req.body,["userId","user_id","id"])),a=money(pick(req.body,["amount","valor"]));
if(!Number.isInteger(id)||!Number.isFinite(a)||a<=0)return res.status(400).json({error:"Valor inválido."});
await c.query("BEGIN");const r=await c.query("UPDATE users SET balance=balance+$1 WHERE id=$2 RETURNING id,username,display_name,balance,pix_key",[a,id]);
if(!r.rowCount){await c.query("ROLLBACK");return res.status(404).json({error:"Conta não encontrada."})}
await c.query(`INSERT INTO transactions(user_id,type,amount,description,counterparty,tx_code) VALUES($1,'deposit',$2,'Dinheiro adicionado','FictiBank',$3)`,[id,a,txCode("DEP")]);
await c.query("COMMIT");res.json({ok:true,user:r.rows[0]})}catch(e){await c.query("ROLLBACK").catch(()=>{});console.error(e);res.status(500).json({error:"Não foi possível adicionar dinheiro."})}finally{c.release()}});

app.post("/api/pix",async(req,res)=>{
const c=await pool.connect();try{
const senderId=Number(pick(req.body,["senderId","sender_id","userId","user_id","id"]));
const key=pick(req.body,["receiverPixKey","receiver_pix_key","pixKey","pix_key","recipientPixKey","recipient","key","chave"]).toLowerCase();
const a=money(pick(req.body,["amount","valor"]));
if(!Number.isInteger(senderId)||!key||!Number.isFinite(a)||a<=0)return res.status(400).json({error:"Dados do Pix inválidos."});
await c.query("BEGIN");
const s=await c.query("SELECT id,username,display_name,balance,pix_key FROM users WHERE id=$1 FOR UPDATE",[senderId]);
const r=await c.query("SELECT id,username,display_name,balance,pix_key FROM users WHERE pix_key=$1 OR username=$1 FOR UPDATE",[key]);
if(!s.rowCount){await c.query("ROLLBACK");return res.status(404).json({error:"Conta de origem não encontrada."})}
if(!r.rowCount){await c.query("ROLLBACK");return res.status(404).json({error:"Chave Pix não encontrada."})}
if(s.rows[0].id===r.rows[0].id){await c.query("ROLLBACK");return res.status(400).json({error:"Você não pode enviar Pix para a própria conta."})}
if(Number(s.rows[0].balance)<a){await c.query("ROLLBACK");return res.status(400).json({error:"Saldo insuficiente."})}
await c.query("UPDATE users SET balance=balance-$1 WHERE id=$2",[a,senderId]);
await c.query("UPDATE users SET balance=balance+$1 WHERE id=$2",[a,r.rows[0].id]);
const code=txCode("PIX");
await c.query(`INSERT INTO transactions(user_id,type,amount,description,counterparty,tx_code) VALUES($1,'pix_sent',$2,$3,$4,$5)`,
[senderId,-a,`Pix enviado para ${r.rows[0].display_name}`,r.rows[0].pix_key,code]);
await c.query(`INSERT INTO transactions(user_id,type,amount,description,counterparty,tx_code) VALUES($1,'pix_received',$2,$3,$4,$5)`,
[r.rows[0].id,a,`Pix recebido de ${s.rows[0].display_name}`,s.rows[0].pix_key,`${code}-R`]);
await c.query("INSERT INTO notifications(user_id,message) VALUES($1,$2)",[r.rows[0].id,`Você recebeu um Pix de ${s.rows[0].display_name} no valor de R$ ${a.toFixed(2).replace(".",",")}.`]);
await c.query("COMMIT");
const u=await pool.query("SELECT id,username,display_name,balance,pix_key FROM users WHERE id=$1",[senderId]);
res.json({ok:true,user:u.rows[0],txCode:code,receipt:{code,amount:a,from:s.rows[0].pix_key,to:r.rows[0].pix_key,receiverName:r.rows[0].display_name,createdAt:new Date().toISOString()}});
}catch(e){await c.query("ROLLBACK").catch(()=>{});console.error("PIX:",e);if(e.code==="23505")return res.status(409).json({error:"Código de transação duplicado. Tente o Pix novamente."});res.status(500).json({error:"Não foi possível enviar o Pix."})}finally{c.release()}});

app.post("/api/pix/qr",async(req,res)=>{try{const QRCode=require("qrcode"),key=pick(req.body,["pixKey","pix_key","key","chave"]).toLowerCase();if(!key)return res.status(400).json({error:"Chave Pix não informada."});res.json({ok:true,pixKey:key,qr:await QRCode.toDataURL(`FICTIBANK|PIX|${key}`)})}catch(e){console.error(e);res.status(500).json({error:"Não foi possível gerar o QR Code."})}});
app.post("/api/notifications/read",async(req,res)=>{try{const id=Number(pick(req.body,["userId","user_id","id"]));await pool.query("UPDATE notifications SET read=TRUE WHERE user_id=$1",[id]);res.json({ok:true})}catch{res.status(500).json({error:"Não foi possível atualizar notificações."})}});
app.get(/.*/,(_,res)=>res.sendFile(path.join(__dirname,"public","index.html")));

initDb().then(()=>app.listen(PORT,()=>console.log(`FictiBank online na porta ${PORT}`))).catch(e=>{console.error("Falha ao iniciar banco:",e);process.exit(1)});
                                                                                                                                   
