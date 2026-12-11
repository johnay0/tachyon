import { b64encode } from "../src/lib/util";

export const UUID = "d0eac5a6-e778-484a-b07c-656a68a71ed7";
export const REALITY_PBK = "X1foaxZcFC5Kwbf1NO2_54_PuXxKsWUTjhq2czaD4AE";
export const WG_PRIV = "qOVhtnfYFdXXrck1D8L8FuIoooS9x1h2XM0GteHFQX8=";
export const WG_PUB = "Tgy4VeKK2ptSl//OuMw/20ouw6JlwdXSKxqRg1QzIlU=";
export const SS2022_KEY = "7q50TOvRhrTbqyI2+DtSYg==";

const vmessJson = {
  v: "2",
  ps: "VMess WS TLS",
  add: "vm.example.com",
  port: "443",
  id: UUID,
  aid: "0",
  scy: "auto",
  net: "ws",
  type: "none",
  host: "cdn.example.com",
  path: "/vmess?ed=2048",
  tls: "tls",
  sni: "cdn.example.com",
  alpn: "h2,http/1.1",
  fp: "chrome",
};

export const LINKS: Record<string, string> = {
  vlessReality: `vless://${UUID}@1.2.3.4:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&fp=chrome&pbk=${REALITY_PBK}&sid=6ba85179e30d4fc2&type=tcp#%F0%9F%87%AF%F0%9F%87%B5%20Reality%20Tokyo`,
  vlessWs: `vless://${UUID}@ws.example.com:443?encryption=none&security=tls&sni=ws.example.com&type=ws&host=ws.example.com&path=%2Fws%3Fed%3D2048#VLESS%20WS`,
  vlessGrpc: `vless://${UUID}@grpc.example.com:443?type=grpc&serviceName=grpcsvc&security=tls&sni=grpc.example.com&alpn=h2#gRPC`,
  vlessHttpUpgrade: `vless://${UUID}@hu.example.com:80?type=httpupgrade&host=hu.example.com&path=%2Fup&security=none#HU`,
  vmess: `vmess://${b64encode(JSON.stringify(vmessJson))}`,
  vmessTcp: `vmess://${b64encode(JSON.stringify({ v: "2", ps: "plain", add: "5.6.7.8", port: 10086, id: UUID, aid: 0, net: "tcp", type: "none", tls: "" }))}`,
  trojan: `trojan://p%40ss@tr.example.com:443?sni=tr.example.com&type=ws&path=%2Ftr&host=tr.example.com#Trojan%20WS`,
  trojanPlain: `trojan://secret@tr2.example.com:443#Trojan`,
  ss: `ss://${b64encode("aes-256-gcm:password", true)}@1.2.3.4:8388#SS%20AEAD`,
  ss2022: `ss://2022-blake3-aes-128-gcm:${encodeURIComponent(SS2022_KEY)}@1.2.3.4:8389#SS2022`,
  ssLegacy: `ss://${b64encode("chacha20-ietf-poly1305:pw@9.9.9.9:443")}#Legacy`,
  ssObfs: `ss://${b64encode("aes-128-gcm:pw", true)}@1.2.3.4:8388?plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Dexample.com#Obfs`,
  hy2: `hysteria2://pass@hy2.example.com:443?sni=hy2.example.com&obfs=salamander&obfs-password=xx&insecure=1#Hy2`,
  hy2Hop: `hy2://pass@hy2.example.com:443?mport=20000-30000&sni=hy2.example.com#Hop`,
  hy1: `hysteria://hy.example.com:443?protocol=udp&auth=pw&peer=hy.example.com&upmbps=50&downmbps=100&alpn=hysteria&obfs=xplus&obfsParam=secret#Hy1`,
  tuic: `tuic://${UUID}:pass@tuic.example.com:443?congestion_control=bbr&alpn=h3&sni=tuic.example.com&udp_relay_mode=native#TUIC`,
  anytls: `anytls://pass@at.example.com:443?sni=at.example.com#AnyTLS`,
  socks: `socks5://user:pass@1.2.3.4:1080#SOCKS`,
  http: `http://user:pass@1.2.3.4:8080#HTTP`,
  https: `https://user:pass@proxy.example.com:443#HTTPS`,
  wg: `wireguard://${encodeURIComponent(WG_PRIV)}@162.159.192.1:2408?publickey=${encodeURIComponent(WG_PUB)}&address=172.16.0.2/32,2606:4700::2/128&mtu=1280&reserved=1,2,3#WARP`,
  ssh: `ssh://root:pw@1.2.3.4:22#SSH`,
  naive: `naive+https://user:pass@naive.example.com:443#Naive`,
};

export const UNSUPPORTED = [
  `vless://${UUID}@x.example.com:443?type=xhttp&security=tls#xhttp`,
  `vless://${UUID}@x.example.com:443?type=kcp#kcp`,
  `ssr://abcdef`,
];

export const CLASH_YAML = `
mixed-port: 7890
proxies:
  - name: "c-ss"
    type: ss
    server: 1.2.3.4
    port: 8388
    cipher: aes-128-gcm
    password: "pw"
    plugin: obfs
    plugin-opts: { mode: tls, host: bing.com }
  - name: "c-vmess"
    type: vmess
    server: vm.example.com
    port: 443
    uuid: ${UUID}
    alterId: 0
    cipher: auto
    tls: true
    servername: vm.example.com
    network: ws
    ws-opts: { path: /path, headers: { Host: vm.example.com } }
  - name: "c-vless-reality"
    type: vless
    server: 1.2.3.4
    port: 443
    uuid: ${UUID}
    network: tcp
    tls: true
    flow: xtls-rprx-vision
    servername: www.apple.com
    client-fingerprint: safari
    reality-opts: { public-key: ${REALITY_PBK}, short-id: "abcd" }
  - name: "c-trojan-grpc"
    type: trojan
    server: tr.example.com
    port: 443
    password: pw
    network: grpc
    sni: tr.example.com
    grpc-opts: { grpc-service-name: svc }
  - name: "c-hy2"
    type: hysteria2
    server: hy.example.com
    port: 443
    password: pw
    up: "30 Mbps"
    down: "200 Mbps"
    obfs: salamander
    obfs-password: x
  - name: "c-tuic"
    type: tuic
    server: tu.example.com
    port: 443
    uuid: ${UUID}
    password: pw
    alpn: [h3]
  - name: "c-wg"
    type: wireguard
    server: 162.159.192.1
    port: 2408
    ip: 172.16.0.2
    private-key: ${WG_PRIV}
    public-key: ${WG_PUB}
    mtu: 1280
  - name: "c-socks"
    type: socks5
    server: 1.2.3.4
    port: 1080
  - name: "c-unsupported"
    type: snell
    server: 1.2.3.4
    port: 1
proxy-groups: []
rules: []
`;

export const SINGBOX_JSON = JSON.stringify({
  log: { level: "info" },
  outbounds: [
    { type: "selector", tag: "select", outbounds: ["a", "b"] },
    { type: "shadowsocks", tag: "a", server: "1.1.1.1", server_port: 1, method: "aes-128-gcm", password: "x" },
    { type: "vless", tag: "b", server: "2.2.2.2", server_port: 443, uuid: UUID, tls: { enabled: true, server_name: "b.com" }, detour: "a" },
    { type: "direct", tag: "direct" },
  ],
});
