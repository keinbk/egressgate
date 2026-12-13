#!/bin/bash
# Развёртывание виртуального офиса в контейнере ASUS (110 services).
# Запускается внутри контейнера: bash /opt/egress-office/examples/office/deploy_office.sh
set -e

CODE=/opt/egress-office
HUB=/var/lib/egress-office
ROLES="bitrix:parser:task_intake:files manager:estimator:manage:files,message estimator:estimator:estimate,parse_act:sign:estimates,files buyer:buyer:price_lookup:files sup-a:buyer:price_a:files sup-b:buyer:price_b:files print:parser:print:files director:estimator:sign_approve:sign:estimates,files scan:parser:scan:files mail:estimator:send_mail:message,files"

export EGRESSGATE_DATA=$HUB
export EGRESSGATE_CERTS=$HUB/certs
export SHARE_DIR=/srv/egress/office

mkdir -p "$HUB" "$SHARE_DIR"
cd "$CODE"

echo "--- ключи, роли, ящики ---"
[ -f "$HUB/keys/signing.key" ] || node tools/keys.js init >/dev/null
node tools/roles.js add owner --rights "danger:approve,sign:estimates,files,message" >/dev/null 2>&1 || true
node tools/share.js init >/dev/null 2>&1 || true

echo "--- удостоверения и работники ---"
for row in $ROLES; do
  IFS=':' read -r id profile caps rights <<< "$row"
  if [ ! -f "$HUB/identities/$id.json" ]; then
    node tools/identity.js issue "$id" --id "$id" --rights "$rights" --days 30 >/dev/null
  fi
  node tools/dispatch.js worker add --id "$id" --profile "$profile" --capabilities "$caps" >/dev/null 2>&1 || true
done

echo "--- маршрут смет ---"
cat > "$HUB/routes.json" <<'EOF'
{
 "version": 1,
 "routes": [
  { "id": "smeta", "pattern": "смет|кп|офис", "stream": "tcp", "checks": ["command:node -e process.exit(0)"] }
 ]
}
EOF

mkdir -p /etc/egress-office
if [ ! -f /etc/egress-office/suppliers.env ]; then
  # ключи поставщика B кладёт владелец: RS_LOGIN / RS_PASS, файл не в git
  cat > /etc/egress-office/suppliers.env <<'EOF'
# ключи поставщика B для узла sup-b (заполняет владелец): RS_LOGIN / RS_PASS
# адреса API поставщиков (заполняет владелец): SUP_A_API / SUP_B_API
EOF
  chmod 600 /etc/egress-office/suppliers.env
fi

echo "--- службы 10 узлов ---"
for row in $ROLES; do
  IFS=':' read -r id profile caps rights <<< "$row"
  cat > "/etc/systemd/system/office-$id.service" <<EOF
[Unit]
Description=EgressGate office node: $id
After=network-online.target

[Service]
Environment=EGRESSGATE_DATA=$HUB
Environment=EGRESSGATE_CERTS=$HUB/certs
Environment=SHARE_DIR=/srv/egress/office
Environment=OFFICE_LIVE=1
Environment=RS_INDEX=$HUB/sup_b_index.json
Environment=PYTHONIOENCODING=utf-8
EnvironmentFile=-/etc/egress-office/suppliers.env
ExecStart=/usr/bin/node $CODE/examples/office/daemon.js --role $id --hub $HUB --interval 1500
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
done
cat > /etc/systemd/system/office-asus-worker.service <<EOF
[Unit]
Description=EgressGate office: цех ASUS разбирает акты для офиса
After=network-online.target

[Service]
Environment=EGRESSGATE_DATA=$HUB/worker
Environment=SHARE_DIR=/srv/egress/office
Environment=PYTHONIOENCODING=utf-8
ExecStart=/usr/bin/node $CODE/tools/worker.js --share-only --id office-asus-1 --box office-asus --reply-to office-parse --interval 3000
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
for row in $ROLES; do
  IFS=':' read -r id profile caps rights <<< "$row"
  systemctl enable --now "office-$id" >/dev/null 2>&1 || true
done
systemctl enable --now office-asus-worker >/dev/null 2>&1 || true
sleep 2
echo "--- состояние ---"
systemctl list-units --type=service --no-pager | grep 'office-' | sed 's/  */ /g'
echo "--- готово: hub=$HUB, code=$CODE ---"
echo "засеять: node $CODE/examples/office/seed.js --hub $HUB"
echo "подтвердить: node $CODE/examples/office/approve.js --hub $HUB"
