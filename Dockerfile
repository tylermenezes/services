# syntax = docker/dockerfile:1

# Adjust NODE_VERSION as desired
ARG NODE_VERSION=22.23.1
FROM node:${NODE_VERSION}-slim as base

LABEL fly_launch_runtime="Node.js"

# Node.js app lives here
WORKDIR /app

# Set production environment
ENV NODE_ENV="production"
ARG YARN_VERSION=1.22.19
RUN npm install -g yarn@$YARN_VERSION --force


# Throw-away build stage to reduce size of final image
FROM base as build

# Install packages needed to build node modules
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential node-gyp pkg-config python-is-python3

# Install node modules
COPY --link package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production=false

# Copy application code
COPY --link . .

# Build application
RUN yarn run build

# Remove development dependencies
RUN yarn install --production=true


# Final stage for app image
FROM base

ENV TZ="America/Los_Angeles"
RUN date

# Install obsidian-headless
RUN npm install -g obsidian-headless

# Copy built application
COPY --from=build /app /app
COPY templates /app/templates

# Copy and configure the entrypoint script
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Start the server by default, this can be overwritten at runtime
EXPOSE 3000
ENV DEBUG="services:*"
ENV NODE_OPTIONS=--max_old_space_size=4096
# OBSIDIAN_AUTH_TOKEN  - set to your Obsidian account token
# OBSIDIAN_VAULT_PATH  - path to vault pre-configured via 'ob sync-setup' (default: /vault)
ENTRYPOINT [ "docker-entrypoint.sh" ]
CMD []
