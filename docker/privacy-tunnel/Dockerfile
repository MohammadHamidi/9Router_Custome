# VPN container for 9Router's optional privacy tunnel.
# Runs OpenVPN with YOUR provider profile, exposes an HTTP proxy only while the VPN is up, and a small
# token-protected control API. A firewall kill-switch blocks all other outbound traffic.
FROM node:22-alpine
RUN apk add --no-cache openvpn tinyproxy iptables iproute2 busybox-extras
COPY tinyproxy.conf /etc/tinyproxy/tinyproxy.conf
COPY control.mjs profileSelect.mjs /app/
WORKDIR /app
EXPOSE 8888 9000
# Healthy only while the VPN is connected (the proxy is not started before that)
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD nc -z 127.0.0.1 8888 || exit 1
CMD ["node", "/app/control.mjs"]
