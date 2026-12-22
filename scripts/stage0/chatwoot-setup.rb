# Creates a local test account, a website inbox with mandatory identity validation, and an agent bot.
# Run with: rails runner - < chatwoot-setup.rb   Prints KEY=value lines.
account = Account.find_or_create_by!(name: 'Stage 0')
user = User.find_or_initialize_by(email: 'staff@example.com')
user.name = 'Staff'
# Set CHATWOOT_STAFF_PASSWORD to be able to sign in to the dashboard.
password = ENV['CHATWOOT_STAFF_PASSWORD'].presence
password ||= "Aa1!#{SecureRandom.hex(12)}" if user.new_record?
user.password = password if password
user.skip_confirmation! if user.new_record?
user.save!
AccountUser.find_or_create_by!(account: account, user: user) { |au| au.role = :administrator }

inbox = account.inboxes.find_by(name: 'Store chat')
unless inbox
  channel = Channel::WebWidget.create!(account: account, website_url: 'http://localhost:8000')
  inbox = account.inboxes.create!(name: 'Store chat', channel: channel)
end
inbox.channel.update!(hmac_mandatory: true)

bot = AgentBot.find_or_create_by!(account: account, name: 'Support agent')
bot.update!(outgoing_url: 'http://host.docker.internal:4567/webhook')
AgentBotInbox.find_or_create_by!(inbox: inbox, agent_bot: bot) { |link| link.account = account }

# A new installation otherwise sends the first visitor to a sign-up form.
Redis::Alfred.delete(Redis::Alfred::CHATWOOT_INSTALLATION_ONBOARDING)

puts "CHATWOOT_ACCOUNT_ID=#{account.id}"
puts "CHATWOOT_WIDGET_TOKEN=#{inbox.channel.website_token}"
puts "CHATWOOT_IDENTITY_KEY=#{inbox.channel.hmac_token}"
puts "CHATWOOT_BOT_TOKEN=#{bot.access_token.token}"
puts "CHATWOOT_BOT_SECRET=#{bot.secret}"
