# Liberty OS hosted demo (QR sessions). Build context: the unzipped package folder that holds commercial-demo/.
#   docker build -f commercial-demo/hosted/Dockerfile -t liberty-os-demo .
#   docker run -p 8080:8080 -e DEMO_PUBLIC_URL=https://demo.example.com -e DEMO_PRESENTER_KEY=... liberty-os-demo
# HTTPS comes from the host (Render gives https://<name>.onrender.com). No npm packages are installed.
FROM node:22-slim
WORKDIR /srv/commercial-demo
COPY commercial-demo /srv/commercial-demo
RUN mkdir -p data/hosted && chown -R node:node data/hosted
# the gateway listens on $PORT (Render) or 8080; app copies stay on 127.0.0.1 inside the container
ENV DEMO_GATEWAY_HOST=0.0.0.0 PORT=8080 NODE_ENV=demo DEMO_TRUST_PROXY=1
EXPOSE 8080
# starts as root only to hand the sign-ups disk (DEMO_LEADS_DIR) to the "node" user, then runs as "node" (os/hosted-entry.js)
CMD ["node", "os/hosted-entry.js"]
