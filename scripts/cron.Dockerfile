FROM alpine:3.20
RUN apk add --no-cache curl
CMD ["sh", "-c", "curl -fsS -X POST -H \"x-cron-secret: $CRON_SECRET\" \"$API_BASE_URL/api/payments/cron/auto-release\""]
