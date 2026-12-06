# Minimalist multi-stage static build for owngated (zero external Go modules)
FROM golang:1.24-alpine AS builder
WORKDIR /src
COPY go.mod .
COPY *.go .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/owngated .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=builder /out/owngated /usr/local/bin/owngated
ENTRYPOINT ["/usr/local/bin/owngated"]
CMD ["run", "--config", "/etc/owngated/config.yaml"]
