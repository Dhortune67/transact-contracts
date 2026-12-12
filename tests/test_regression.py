import pytest
from web3 import Web3
from contracts.FreelanceEscrow import FreelanceEscrow

@pytest.fixture
async def escrow_contract(web3, accounts):
    client, freelancer, arbiter = accounts[:3]
    token = accounts[3]
    amount = 1000
    deadline = web3.eth.block_number + 3600
    reviewPeriod = 3600
    disputeWindow = 3600
    title = 'Test Freelance Escrow'
    custodian = accounts[4]
    reviewQueue = accounts[5]
    treasury = accounts[6]
    contract = await FreelanceEscrow.deploy(
        client, freelancer, arbiter, token, amount, deadline, reviewPeriod, disputeWindow, title, custodian, reviewQueue, treasury
    )
    return contract, client, freelancer, arbiter, token, amount, deadline, reviewPeriod, disputeWindow, title, custodian, reviewQueue, treasury

@pytest.mark.asyncio
def test_rejects_infinite_dispute_loop(escrow_contract):
    contract, client, freelancer, arbiter, token, amount, deadline, reviewPeriod, disputeWindow, title, custodian, reviewQueue, treasury = escrow_contract
    await contract.accept()
    await contract.markDelivered()
    await contract.raiseDispute()
    await contract.withdrawDispute()
    assert (await contract.deliveredAt()) == (await contract.deliveredAtBeforeDispute())