FROM rust:1.89-bookworm@sha256:948f9b08a66e7fe01b03a98ef1c7568292e07ec2e4fe90d88c07bb14563c84ff AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock build.rs ./
COPY executor/Cargo.toml ./executor/Cargo.toml
COPY executor/provider-address ./executor/provider-address
COPY executor/protocol ./executor/protocol
RUN mkdir -p executor/src && printf 'fn main() {}\n' > executor/src/main.rs
COPY migrations ./migrations
COPY src ./src
RUN cargo build --locked --release -p acclimate-service

FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* && useradd --system --uid 10001 --no-create-home acclimate
COPY --from=build /src/target/release/acclimate-service /usr/local/bin/acclimate-service
USER 10001:10001
ENV ACCLIMATE_BIND=0.0.0.0:3000
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/acclimate-service"]
