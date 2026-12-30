export function testSocketOptions() {
  return {
    socketBaseUrl: 'https://cloud.example.com',
    socketPath: '/socket.io',
    getToken: () => 'token',
  }
}
