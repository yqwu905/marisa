use anyhow::{Context, Result};
use std::net::{IpAddr, SocketAddr, UdpSocket};

pub fn parse_listen_addr(raw: &str) -> Result<(String, IpAddr)> {
    let raw = raw.trim();
    let ip: IpAddr = if raw.eq_ignore_ascii_case("localhost") {
        [127, 0, 0, 1].into()
    } else {
        raw.parse().context("请输入有效的监听 IP 地址")?
    };
    Ok((ip.to_string(), ip))
}

fn primary_ip(v6: bool) -> Option<IpAddr> {
    let (local, remote) = if v6 {
        ("[::]:0", "[2001:db8::1]:80")
    } else {
        ("0.0.0.0:0", "192.0.2.1:80")
    };
    let sock = UdpSocket::bind(local).ok()?;
    sock.connect(remote).ok()?;
    let ip = sock.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
}
pub fn build_accessible_urls(bound: SocketAddr) -> Vec<String> {
    if !bound.ip().is_unspecified() {
        return vec![format!("http://{bound}")];
    }
    let mut ips: Vec<IpAddr> = vec![if bound.is_ipv6() {
        std::net::Ipv6Addr::LOCALHOST.into()
    } else {
        std::net::Ipv4Addr::LOCALHOST.into()
    }];
    ips.extend(primary_ip(false));
    if bound.is_ipv6() {
        ips.extend(primary_ip(true));
    }
    ips.into_iter()
        .map(|ip| format!("http://{}", SocketAddr::new(ip, bound.port())))
        .collect()
}
