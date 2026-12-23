//! Private loopback transport. Authenticate both ends before transferring a command.
//! Never put the per-launch secret in a URL, command line or WebView.
use anyhow::{ensure, Context, Result};
use rand::random;
use ring::hmac;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{net::Ipv4Addr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};

pub const PROTOCOL: u32 = 1;
pub const HANDSHAKE: Duration = Duration::from_secs(5);
pub const REQUEST_LIMIT: usize = 64 * 1024 * 1024;
pub const RESPONSE_LIMIT: usize = 512 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone)]
pub struct Endpoint {
    pub protocol: u32,
    pub port: u16,
    secret: [u8; 32],
}

impl Endpoint {
    pub fn new(port: u16) -> Self {
        Self {
            protocol: PROTOCOL,
            port,
            secret: random(),
        }
    }
    fn key(&self) -> hmac::Key {
        hmac::Key::new(hmac::HMAC_SHA256, &self.secret)
    }
    pub async fn connect(&self) -> Result<TcpStream> {
        ensure!(self.protocol == PROTOCOL, "Marisa Daemon 协议版本不兼容");
        timeout(HANDSHAKE, async {
            let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port)).await?;
            socket.set_nodelay(true)?;
            let nonce: [u8; 32] = random();
            socket.write_all(&nonce).await?;
            let mut response = [0; 64];
            socket.read_exact(&mut response).await?;
            let (challenge, proof) = response.split_at(32);
            let key = self.key();
            verify(&key, &[b"server", &nonce[..], challenge].concat(), proof)?;
            let msg = [b"client".as_slice(), &nonce, challenge].concat();
            socket.write_all(hmac::sign(&key, &msg).as_ref()).await?;
            ensure!(socket.read_u8().await? == 1, "Marisa Daemon 正在重启");
            Ok(socket)
        })
        .await
        .context("Marisa Daemon 连接超时")?
    }
    pub async fn authenticate(&self, socket: &mut TcpStream) -> Result<()> {
        socket.set_nodelay(true)?;
        let key = self.key();
        let mut nonce = [0; 32];
        socket.read_exact(&mut nonce).await?;
        let challenge: [u8; 32] = random();
        let msg = [b"server".as_slice(), &nonce, &challenge].concat();
        let tag = hmac::sign(&key, &msg);
        socket
            .write_all(&[&challenge[..], tag.as_ref()].concat())
            .await?;
        let mut proof = [0; 32];
        socket.read_exact(&mut proof).await?;
        verify(
            &key,
            &[b"client".as_slice(), &nonce, &challenge].concat(),
            &proof,
        )
    }
}

fn verify(key: &hmac::Key, msg: &[u8], proof: &[u8]) -> Result<()> {
    hmac::verify(key, msg, proof).map_err(|_| anyhow::anyhow!("Marisa Daemon 认证失败"))
}

pub async fn send<T: Serialize>(socket: &mut TcpStream, data: &T, limit: usize) -> Result<()> {
    let bytes = serde_json::to_vec(data)?;
    ensure!(bytes.len() <= limit, "Marisa IPC 消息过大");
    socket.write_u32(bytes.len().try_into()?).await?;
    socket.write_all(&bytes).await?;
    Ok(())
}

pub async fn read<T: DeserializeOwned>(socket: &mut TcpStream, limit: usize) -> Result<T> {
    let len = socket.read_u32().await? as usize;
    ensure!(len <= limit, "Marisa IPC 消息过大");
    let mut bytes = vec![0; len];
    socket.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}
