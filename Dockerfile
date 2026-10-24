# syntax=docker/dockerfile:1

# Stage 1: Build the app
FROM node:22-alpine AS builder

WORKDIR /app

# Install dependencies first (layer caching)
COPY package.json package-lock.json ./
RUN npm ci

# Copy the rest of the source code
COPY . .

# Build the production assets into dist/
RUN npm run build

# Stage 2: Serve the app with Nginx
FROM nginx:alpine AS runner

# Copy custom Nginx configuration with Cross-Origin Isolation headers for WASM
COPY nginx.conf /etc/nginx/conf.d/default.conf

# Copy build artifacts from builder stage
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
